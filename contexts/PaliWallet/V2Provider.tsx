"use client";
import { useCallback, useMemo, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "react-query";
import { UTXOTransaction } from "syscoinjs-lib";
import PaliWalletContextProvider, {
  IPaliWalletContext,
} from "./Provider";
import { utils as syscoinUtils } from "syscoinjs-lib";
import { PaliWallet } from "./types";
import { isP2mrPaymentAddress, isValidSyscoinAddress, isValidUtxoAccount } from "utils/utxo-account";
import { useConstants } from "@contexts/useConstants";
import {
  getSyscoinChainId,
  resolveSyscoinIsTestnet,
} from "utils/network-config";
import {
  getPaliNevmQueryAction,
  isPaliUtxoQueryReady,
  PaliWalletNetworkType,
} from "./network-query-policy";
import {
  assertSelectedPaymentAccount,
  paliFundingIdentifier,
  discoverPaliUtxoAccount,
  getPaliSyscoinSwitchRequest,
  readPaliBitcoinBasedState,
} from "./utxo-network";
import { createQueuedAccountChangeHandler } from "./account-change-queue";
import { getNevmAccountUpdateFromEvent } from "./account-event";
import {
  getPaliNotificationEvent,
  isMatchingPaliEthereumProvider,
  selectPaliUtxoProvider,
} from "./injected-provider";

import { createPaliMobileWallet, isMobileProject, mobileNetwork, type MobileWalletState } from "./mobile-wallet";

export interface ProviderState {
  xpub: string;
  blockExplorerURL: string;
  isUnlocked: boolean;
  chainId: string;
}

export interface Account {
  supportsPartialPsbt?: boolean;
  paymentCommitment?: string;
  paymentFundingAddress?: string;
  paymentSignatureSuite?: string;
  address: string;
  id: number;
  isTrezorWallet: boolean;
  isLedgerWallet?: boolean;
  label: string;
  transactions: PaliWallet.Transaction[];
  assets: Assets;
  xpub?: string;
  balances?: Balances;
}

export interface Assets {
  ethereum: any[];
  syscoin: any[];
}

export interface Balances {
  syscoin: number;
  ethereum: number;
}

interface RequestArguments {
  /** The RPC method to request. */
  method: string;

  /** The params of the RPC method, if any. */
  params?: unknown[] | Record<string, unknown>;
}

interface Provider {
  wallet: string;
  chainType: string;
  request: (args: RequestArguments) => Promise<any>;
  enable: () => Promise<string[]>;
  disable: () => Promise<string[]>;
  isBitcoinBased: () => boolean;
}

export interface IPaliWalletV2Context extends IPaliWalletContext {
  paymentSignatureSuite?: string;
  paymentCommitment?: string;
  chainType: string | undefined;
  isBitcoinBased: boolean;
  switchTo: (networkType: PaliWalletNetworkType) => Promise<void>;
  changeAccount: () => Promise<any>;
  bindWallet: (forEthereum?: boolean) => void;
  isEVMInjected: boolean;
  isLoading: boolean;
  isSwitchingToUtxo: boolean;

}

declare global {
  interface Window {
    pali: Provider;
    paliCanary?: Provider;
  }
}

export const PaliWalletV2Provider: React.FC<{
  children: React.ReactElement;
}> = ({ children }) => {
  const queryClient = useQueryClient();
  const { constants, refetch: refetchConstants } = useConstants();
  const networkSwitchTarget = useRef<PaliWalletNetworkType | null>(null);
  const [isSwitchingToUtxo, setIsSwitchingToUtxo] = useState(false);
  
  const project = constants?.walletconnectProjectId ?? "";
  const scope = mobileNetwork(constants);
  const scopeKey = scope?.genesis;
  const endpoint = constants?.rpc.utxo;
  const currentMobileScope = useRef(scope);
  currentMobileScope.current = scope;
  const mobileConfigured = Boolean(isMobileProject(project) && scope && endpoint);
  const [mobileState, setMobileState] = useState<MobileWalletState>({});
  const [mobileSelected, setMobileSelected] = useState(false);
  const mobileSelection = useRef(false);
  const [mobile] = useState(() => createPaliMobileWallet(setMobileState));
  // A configuration change always requires a new explicit pairing.
  useEffect(() => {
    mobile.disconnect();
  }, [mobile, project, scopeKey, endpoint]);
  const connectMobile = useCallback(async () => {
    if (!scope || !endpoint || !isMobileProject(project)) return;
    mobileSelection.current = true;
    setMobileSelected(true);
    await mobile.connect(project, scope, endpoint);
  }, [mobile, project, scope, endpoint]);

  const disconnectMobile = useCallback(() => {
    mobileSelection.current = false;
    setMobileSelected(false);
    mobile.disconnect();
  }, [mobile]);

  const assertMobilePolicy = useCallback(async (address?: string, fundingAccount?: string) => {
    if (!mobileSelection.current) return;
    await mobile.assertTransferAccount(currentMobileScope.current, mobileState.account, address, fundingAccount);
  }, [mobile, mobileState.account]);

  const boundUtxoProvider = useRef<Provider>();
  const installed = useQuery(["pali", "injected-provider"], {
    queryFn: () => {
      if (typeof window === "undefined") return null;
      const ethereum = window.ethereum;
      const utxo = boundUtxoProvider.current ??
        selectPaliUtxoProvider(window.pali, window.paliCanary, ethereum);
      return { utxo, ethereum };
    },
    // The provider objects are live handles. Retain their exact identity even
    // when an injected provider is a plain object.
    structuralSharing: false,
    isDataEqual: (previous, next) =>
      previous === next || Boolean(
        previous && next && previous.utxo === next.utxo &&
        previous.ethereum === next.ethereum
      ),
    refetchInterval: 1000,
    enabled: typeof window !== "undefined",
  });

  const utxo = boundUtxoProvider.current ?? installed.data?.utxo;
  const isInstalled = Boolean(utxo);
  const injectedPaliOwnsNevm = isMatchingPaliEthereumProvider(utxo, installed.data?.ethereum);
  // When Pali owns the site's injected NEVM provider, retain its existing
  // combined mode switching. A separate UTXO signer is offered alongside an
  // independent NEVM injection (e.g. MetaMask), including with Pali installed.
  const mobileAvailable = mobileConfigured && (!injectedPaliOwnsNevm || mobileSelected);
  const isEVMInjected = !mobileSelected && injectedPaliOwnsNevm;
  const channel = utxo?.wallet;
  const bindWallet = useCallback((forEthereum = false) => {
    if (!forEthereum && mobileSelection.current) {
      mobile.assertAccount(mobileState.account);
      return;
    }
    if (!utxo || (boundUtxoProvider.current && boundUtxoProvider.current !== utxo)) {
      throw new Error("Pali wallet selection changed. Select the wallet again.");
    }
    if (forEthereum && !isMatchingPaliEthereumProvider(utxo, window.ethereum)) {
      throw new Error("The selected Pali wallet does not own the active EVM provider");
    }
    // Preserve the channel behind an interactive request or selected account.
    boundUtxoProvider.current = utxo;
  }, [mobile, mobileState.account, utxo]);

  const isBridgeTestnet = resolveSyscoinIsTestnet(constants);

  const isBitcoinBased = useQuery(["pali", "isBitcoinBased", channel], {
    queryFn: async () => {
      if (!utxo) return false;
      return readPaliBitcoinBasedState(utxo);
    },
    enabled: isInstalled && typeof window !== "undefined",
    refetchInterval: 1000,
  });

  const providerState = useQuery<ProviderState | null>(["pali", "provider-state", channel], {
    queryFn: async (): Promise<ProviderState | null> => {
      if (!utxo) return null;
      try {
        return await utxo.request({
          method: "wallet_getProviderState",
        });
      } catch (error) {
        return null;
      }
    },
    enabled: isInstalled && typeof window !== "undefined",
  });

  const requestAccounts = useCallback(() => {
    bindWallet();
    return utxo!.request({
      method: "sys_requestAccounts",
    }) as Promise<(string | { success: boolean })[]>;
  }, [bindWallet, utxo]);

  // Automatic queries may only discover an existing connection. Opening the
  // account picker here can create a hidden pending request before the user
  // clicks Connect, causing every later wallet action to appear unresponsive.
  const utxoAccount = useQuery(["pali", "utxo-account", channel], {
    queryFn: () => discoverPaliUtxoAccount(utxo!),
    enabled: isPaliUtxoQueryReady(
      isInstalled,
      isBitcoinBased.isFetched,
      isBitcoinBased.data,
      isSwitchingToUtxo
    ),
    retry: false,
    refetchOnWindowFocus: false,
  });

  // Get full account details (including xpub) after connection
  const accountDetails = useQuery(["pali", "account-details", channel], {
    queryFn: async () => {
      const account: Account = await utxo!.request({
        method: "wallet_getAccount",
      });
      return account;
    },
    enabled: Boolean(
      utxoAccount.data &&
        isBitcoinBased.data === true &&
        !isSwitchingToUtxo
    ),
    retry: false,
    refetchOnWindowFocus: false,
  });

  // Extract the account from the connection result
  const finalAccount = mobileSelected ? null : accountDetails.data || null;
  const selectedMobileAccount = mobileSelected ? mobileState.account : undefined;

  const changeAccount = useCallback(async () => {
    if (mobileSelection.current) return connectMobile();
    bindWallet();
    const previousNevmAccount = queryClient.getQueryData<string | null>([
      "nevm",
      "account",
    ]);
    const result = await utxo!.request({
      method: "wallet_changeAccount",
    });

    // Do not rely solely on wallet events: providers can emit their first
    // account-change notification before eth_accounts reflects the selection.
    const { data: bitcoinBased } = await isBitcoinBased.refetch();
    if (bitcoinBased) {
      await Promise.all([utxoAccount.refetch(), accountDetails.refetch()]);
    } else if (isEVMInjected) {
      const notifiedNevmAccount = queryClient.getQueryData<string | null>([
        "nevm",
        "account",
      ]);

      // The event path writes its authoritative address directly. Only fall
      // back to discovery when no account update arrived with the popup.
      if (notifiedNevmAccount === previousNevmAccount) {
        await queryClient.cancelQueries(["nevm", "account"]);
        await queryClient.invalidateQueries(["nevm"]);
      }
    }

    return result;
  }, [
    accountDetails,
    connectMobile,
    bindWallet,
    utxo,
    isBitcoinBased,
    isEVMInjected,
    queryClient,
    utxoAccount,
  ]);

  const xpubAddress = finalAccount ? paliFundingIdentifier(finalAccount) : undefined;
  const sysAddress = useMemo(
    () =>
      finalAccount &&
      isValidSyscoinAddress(finalAccount.address, isBridgeTestnet) &&
      isValidUtxoAccount(xpubAddress, isBridgeTestnet, finalAccount.address)
        ? finalAccount.address
        : undefined,
    [finalAccount, xpubAddress, isBridgeTestnet]
  );

  const balance = finalAccount?.balances?.syscoin;

  const connectWallet = useCallback(async () => {
    if (mobileSelection.current) return connectMobile();
    const result = await requestAccounts();
    const selectedAccount = result[0];
    if (
      !selectedAccount ||
      (typeof selectedAccount !== "string" && !selectedAccount.success)
    ) {
      return;
    }

    const { data: discoveredAccount } = await utxoAccount.refetch();
    if (discoveredAccount) {
      await accountDetails.refetch();
    }
  }, [requestAccounts, utxoAccount, accountDetails, connectMobile]);

  const requestUtxoSignature = useCallback(async (
    method: "sys_sign" | "sys_signAndSend", transaction: UTXOTransaction, fundingAccount?: string
  ): Promise<any> => {
    if (mobileSelection.current) return mobile.sign(currentMobileScope.current, selectedMobileAccount, method, transaction, fundingAccount);
    bindWallet();
    await assertSelectedPaymentAccount(fundingAccount, () => utxo!.request({ method: "wallet_getAccount" }));
    if (mobileSelection.current) throw new Error("Pali wallet selection changed. Review the transfer again.");
    return utxo!.request({ method, params: [transaction] });
  }, [bindWallet, mobile, selectedMobileAccount, utxo]);

  const sendTransaction = useCallback(
    async (transaction: UTXOTransaction, fundingAccount?: string) => {
      const response = await requestUtxoSignature("sys_signAndSend", transaction, fundingAccount);

      if (response.success === false) {
        return Promise.reject("unable to sign transaction");
      }

      // Handle different response formats:
      // 1. If response has txid (ISysTransaction), use it directly
      // 2. Fallback to PSBT parsing (legacy format)
      if (response.txid) {
        // ISysTransaction format - this is what sys_signAndSend returns
        return {
          tx: response.txid,
          error: null,
        };
      } else {
        // Fallback to PSBT parsing (legacy format)
        const unserializedResp = syscoinUtils.importPsbtFromJson(
          response,
          isBridgeTestnet
            ? syscoinUtils.syscoinNetworks.testnet
            : syscoinUtils.syscoinNetworks.mainnet
        );

        const transaction = unserializedResp.psbt.extractTransaction();

        return {
          tx: transaction.getId(),
          error: null,
        };
      }
    },
    [isBridgeTestnet, requestUtxoSignature]
  );

  const signTransaction = useCallback(async (transaction: UTXOTransaction, fundingAccount?: string) => {
    const response = await requestUtxoSignature("sys_sign", transaction, fundingAccount);

    if (response.success === false || !response.psbt) {
      return Promise.reject("unable to sign transaction");
    }

    return response as UTXOTransaction;
  }, [requestUtxoSignature]);

  const switchTo = useCallback(
    async (networkType: PaliWalletNetworkType) => {
      if (mobileSelection.current && networkType === "bitcoin") return;
      if (!isInstalled || !utxo) {
        return Promise.reject("Pali Wallet is not installed");
      }

      bindWallet(networkType === "ethereum");
      networkSwitchTarget.current = networkType;
      if (networkType === "bitcoin") {
        setIsSwitchingToUtxo(true);
      }

      try {
        const activeConstants = constants ?? (await refetchConstants()).data;
        if (!activeConstants) {
          return Promise.reject("Bridge network configuration is unavailable");
        }
        const activeIsTestnet = resolveSyscoinIsTestnet(activeConstants);

        if (networkType === "bitcoin") {
          const { data: wasAlreadyOnUtxo } = await isBitcoinBased.refetch();

          // Stop active wallet-backed EVM queries before Pali changes mode.
          if (
            getPaliNevmQueryAction(
              isEVMInjected,
              wasAlreadyOnUtxo,
              networkType
            ) === "cancel"
          ) {
            await queryClient.cancelQueries(["nevm"]);
          }
          await utxo.request(
            getPaliSyscoinSwitchRequest(
              activeIsTestnet,
              Boolean(wasAlreadyOnUtxo)
            )
          );
          await isBitcoinBased.refetch();
          return;
        }

        if (networkType === "ethereum") {
          const chainId = Number(activeConstants.chain_id);
          const ethereum = window.ethereum;
          if (!isMatchingPaliEthereumProvider(utxo, ethereum)) {
            throw new Error(
              "The selected Pali wallet does not own the active EVM provider"
            );
          }
          await ethereum.request({
            method: "eth_changeUTXOEVM",
            params: [
              {
                chainId: Number.isFinite(chainId)
                  ? chainId
                  : getSyscoinChainId(activeIsTestnet),
              },
            ],
          });
          const { data: bitcoinBased } = await isBitcoinBased.refetch();
          if (
            getPaliNevmQueryAction(
              isEVMInjected,
              bitcoinBased,
              networkType
            ) === "refresh"
          ) {
            await queryClient.invalidateQueries(["nevm"]);
          }
          return;
        }

        return Promise.reject("Invalid network type");
      } finally {
        if (networkType === "bitcoin") {
          setIsSwitchingToUtxo(false);
        }
        networkSwitchTarget.current = null;
      }
    },
    [
      finalAccount,
      bindWallet,
      utxo,
      isBitcoinBased,
      isInstalled,
      queryClient,
      isEVMInjected,
      constants,
      refetchConstants,
    ]
  );

  const isLoading = installed.isLoading || isBitcoinBased.isLoading;

  // Listen for account changes
  useEffect(() => {
    if (mobileSelected || !isInstalled || !utxo) return;

    const refreshQueriesForActiveNetwork = async () => {
      const currentAction = getPaliNevmQueryAction(
        isEVMInjected,
        isBitcoinBased.data,
        networkSwitchTarget.current
      );
      if (currentAction === "cancel") {
        await queryClient.cancelQueries(["nevm"]);
      }

      const { data: bitcoinBased } = await isBitcoinBased.refetch();
      const nextAction = getPaliNevmQueryAction(
        isEVMInjected,
        bitcoinBased,
        networkSwitchTarget.current
      );
      if (nextAction === "refresh") {
        await queryClient.invalidateQueries(["nevm"]);
        return bitcoinBased;
      }

      if (nextAction === "cancel" && currentAction !== "cancel") {
        await queryClient.cancelQueries(["nevm"]);
      }

      return bitcoinBased;
    };

    // Handle any account changes (both UTXO and EVM)
    const handleAccountsChanged = createQueuedAccountChangeHandler(
      async () => {
        const bitcoinBased = await refreshQueriesForActiveNetwork();
        if (
          bitcoinBased &&
          networkSwitchTarget.current !== "ethereum"
        ) {
          await Promise.all([utxoAccount.refetch(), accountDetails.refetch()]);
        }
      }
    );

    const applyNevmAccountEvent = async (accounts: unknown) => {
      const account = getNevmAccountUpdateFromEvent(
        accounts,
        isBitcoinBased.data === false ||
          networkSwitchTarget.current === "ethereum"
      );
      if (account === undefined) {
        return false;
      }

      // A popup fallback may already be fetching the previous account. Stop it
      // before committing the authoritative event value so it cannot win the
      // race and restore stale data afterward.
      await queryClient.cancelQueries(["nevm", "account"]);
      queryClient.setQueryData(["nevm", "account"], account);
      return true;
    };

    const handleNevmAccountsChanged = async (accounts: unknown) => {
      if (!(await applyNevmAccountEvent(accounts))) {
        await handleAccountsChanged();
      }
    };

    // Listen for Pali notification events
    const handlePaliNotification = (event: any) => {
      try {
        const eventData = JSON.parse(event.detail);
        const data = eventData.data || eventData;
        
        if (data?.method === 'pali_xpubChanged') {
          void handleAccountsChanged();
        }

        if (data?.method === 'pali_accountsChanged') {
          void handleNevmAccountsChanged(data?.params);
        }

        // React to network-type and chain changes instantly
        if (data?.method === 'pali_isBitcoinBased') {
          void refreshQueriesForActiveNetwork();
        }

        if (data?.method === 'pali_chainChanged') {
          void refreshQueriesForActiveNetwork();
        }

        if (data?.method === 'pali_unlockStateChanged') {
          // When unlocking, refresh whichever side is active
          const unlocked = Boolean(data?.params?.isUnlocked ?? data?.params);
          if (unlocked) {
            // If on UTXO, refresh UTXO account/xpub; if on EVM, invalidate NEVM
            if (
              isBitcoinBased.data &&
              networkSwitchTarget.current !== "ethereum"
            ) {
              utxoAccount.refetch();
              accountDetails.refetch();
            } else {
              void refreshQueriesForActiveNetwork();
            }
          }
        }
      } catch (error) {
        // Ignore parsing errors
      }
    };

    const notification = getPaliNotificationEvent(utxo.wallet);
    window.addEventListener(notification, handlePaliNotification);
    const ethereum = window.ethereum;

    // Also listen for standard ethereum accountsChanged if in EVM mode
    let ethCleanup: (() => void) | undefined;
    
    if (
      ethereum &&
      isMatchingPaliEthereumProvider(utxo, ethereum) &&
      isEVMInjected &&
      isBitcoinBased.isFetched &&
      !isBitcoinBased.data
    ) {
      const handleEthAccountsChanged = (accounts: unknown) => {
        void handleNevmAccountsChanged(accounts);
      };
      
      ethereum.on("accountsChanged", handleEthAccountsChanged);
      
      ethCleanup = () => {
        if (typeof (ethereum as any).removeListener === 'function') {
          (ethereum as any).removeListener("accountsChanged", handleEthAccountsChanged);
        } else if (typeof (ethereum as any).off === 'function') {
          (ethereum as any).off("accountsChanged", handleEthAccountsChanged);
        }
      };
    }

    // Cleanup function
    return () => {
      window.removeEventListener(notification, handlePaliNotification);
      if (ethCleanup) {
        ethCleanup();
      }
    };
  }, [
    isInstalled,
    mobileSelected,
    utxo,
    isEVMInjected,
    isBitcoinBased.data,
    isBitcoinBased.isFetched,
    queryClient,
  ]); // Dependencies needed for proper cleanup/setup

  const value: IPaliWalletV2Context = useMemo(
    () => ({
      isInstalled: isInstalled || mobileSelected,
      sendTransaction,
      signTransaction,
      supportsPartialUtxoSigning: mobileSelected ? Boolean(selectedMobileAccount?.partial) : Boolean(
        sysAddress && finalAccount?.xpub && !finalAccount.isTrezorWallet && !finalAccount.isLedgerWallet &&
          (!isP2mrPaymentAddress(sysAddress) ||
            (finalAccount.xpub === sysAddress && finalAccount.paymentSignatureSuite === "shrincs-sha256-v1" &&
              finalAccount.paymentCommitment !== undefined && finalAccount.supportsPartialPsbt === true))
      ),
      connectWallet,
      isTestnet: isBridgeTestnet,
      balance,
      connectedAccount: selectedMobileAccount?.address ?? sysAddress,
      paymentSignatureSuite: selectedMobileAccount?.paymentSignatureSuite ??
        (sysAddress && !finalAccount?.isLedgerWallet && !finalAccount?.isTrezorWallet ? finalAccount?.paymentSignatureSuite : undefined),
      paymentCommitment: selectedMobileAccount?.paymentCommitment ?? (sysAddress && finalAccount?.paymentCommitment),
      xpubAddress: selectedMobileAccount?.xpub ?? xpubAddress,
      version: "v2",
      chainType:
        !mobileSelected && providerState.data?.chainId === constants?.chain_id
          ? "nevm"
          : "syscoin",
      isBitcoinBased: mobileSelected || Boolean(isBitcoinBased.data),
      mobileAvailable,
      mobileSelected,
      mobileState,
      connectMobile,
      disconnectMobile,
      assertMobilePolicy,
      switchTo,
      changeAccount,
      bindWallet,
      isEVMInjected,
      isLoading,
      isSwitchingToUtxo,
    }),
    [
      assertMobilePolicy,
      isInstalled,
      mobileAvailable,
      mobileSelected,
      mobileState,
      selectedMobileAccount,
      disconnectMobile,
      connectMobile,
      sendTransaction,
      signTransaction,
      finalAccount,
      connectWallet,
      providerState.data,
      balance,
      sysAddress,
      xpubAddress,
      isBitcoinBased.data,
      switchTo,
      changeAccount,
      bindWallet,
      isEVMInjected,
      isLoading,
      isSwitchingToUtxo,
      isBridgeTestnet,
      constants?.chain_id,
    ]
  );

  // Keep the same provider tree mounted when the user pairs or disconnects.
  // A transport change must not reset the active transfer or its review state.
  return (
    <PaliWalletContextProvider
      override={isInstalled || mobileSelected ? value : undefined}
      mobile={{ mobileAvailable, mobileState, connectMobile, disconnectMobile }}
    >
      {children}
    </PaliWalletContextProvider>
  );
};
