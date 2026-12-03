import { freezeSubmissionHash, submitFreezeBurn } from "components/Bridge/pending-freeze-burn";
import { assertReturnSigningVault, verifyTransferSigningIntent } from "components/Bridge/transfer-signing-intent";
import { paymentProofOptions, returnFreezeMethod } from "utils/bridge-payment";
import { Dispatch } from "react";
import Web3 from "web3";
import { Contract } from "web3-eth-contract";
import { TransactionReceipt } from "web3-core";
import { SYSX_ASSET_GUID } from "../constants";
import { addLog, TransferActions } from "../store/actions";
import { COMMON_STATUS, ETH_TO_SYS_TRANSFER_STATUS, ITransfer } from "../types";
import { syscoin, utils } from "syscoinjs-lib";
import { SendUtxoTransaction } from "@contexts/ConnectedWallet/Provider";
import burnSysx from "./burnSysx";
import { exportPsbtWithPrevouts } from "utils/psbt-prevouts";
import { assertMatchingPaymentAddress } from "utils/utxo-account";
import { toWei } from "web3-utils";
import { captureException } from "@sentry/nextjs";
import { useErc20ManagerContract } from "components/Bridge/hooks/useErc20ManagerContract";

const ERROR_MESSAGE_EVM_ONLY =
  "Method only available when connected on EVM chains";

const freezeAndBurn = (
  contract: Contract,
  transfer: ITransfer,
  dispatch: Dispatch<TransferActions>
) => {
  const amount = toWei(transfer.amount.toString(), "ether");

  const method = returnFreezeMethod(contract, amount, transfer);
  return submitFreezeBurn(transfer, async () => () => new Promise<string>((resolve, reject) => {
    method
      .send({ from: transfer.nevmAddress, gas: 400000, value: amount })
      .once("transactionHash", (result: any) => {
        const hash = transfer.version === "v2" ? freezeSubmissionHash(result, !!transfer.paymentCommitment) :
          typeof result === "string" ? result : result?.hash;
        if (!hash) {
          dispatch(addLog(COMMON_STATUS.ERROR, "Freeze and Burn error - no hash", { error: result }));
          reject("Failed to freeze and burn - no transaction hash received");
        } else {
          resolve(hash);
        }
      })
      .on("error", (error: { message: string }) => {
        dispatch(addLog(COMMON_STATUS.ERROR, "Freeze and Burn error", { error }));
        reject(transfer.version === "v2" ? error : error.message);
      });
  })).then((hash) => {
    dispatch(addLog(ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS, "Freeze and Burn SYS", hash));
    return hash;
  });
};

const confirmFreezeAndBurnSys = async (
  transfer: ITransfer,
  confirmTransaction: (
    chain: "nevm" | "utxo",
    txid: string,
    duration?: number
  ) => Promise<utils.BlockbookTransactionBTC | TransactionReceipt>,
  dispatch: Dispatch<TransferActions>
) => {
  const freezeBurnLog = transfer.logs.find(
    (log) => log.status === "freeze-burn-sys"
  );
  if (!freezeBurnLog) {
    return;
  }
  const transactionHash = freezeBurnLog.payload.data as string;
  try {
    const receipt = await confirmTransaction("nevm", transactionHash);
    if (!receipt) {
      return;
    }
    dispatch(
      addLog(
        ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_FREEZE_BURN_SYS,
        "Confirm Freeze and Burn SYS",
        receipt
      )
    );
  } catch (error: any) {
    captureException(error);
    const isEVMOnlyError =
      error.cause && error.cause.message === ERROR_MESSAGE_EVM_ONLY;
    dispatch(
      addLog(
        COMMON_STATUS.ERROR,
        `Confirm Freeze and Burn error${
          isEVMOnlyError
            ? ": Switch Pali Wallet to the Syscoin NEVM network"
            : ""
        }`,
        {
          error,
        }
      )
    );
    return Promise.reject(error);
  }
};

const mintSysx = async (
  transfer: ITransfer,
  syscoinInstance: syscoin,
  dispatch: Dispatch<TransferActions>,
  sendUtxoTransaction: SendUtxoTransaction
) => {
  const freezeBurnConfirmationLog = transfer.logs.find(
    (log) => log.status === "confirm-freeze-burn-sys"
  );
  if (!freezeBurnConfirmationLog) {
    return;
  }
  const receipt = freezeBurnConfirmationLog.payload.data as TransactionReceipt;
  const intent = await verifyTransferSigningIntent(transfer);
  if (intent.mintSource && intent.mintSource.transactionHash !== receipt.transactionHash.toLowerCase()) {
    throw new Error("Mint source changed. Refresh the transfer.");
  }

  const feeRate = new utils.BN(10);
  const txOpts = { rbf: true };
  // web3 URL + ID and nevm burn txid
  const assetOpts = {
    web3url: process.env.NEXT_PUBLIC_NEVM_RPC_URL || "https://rpc.syscoin.org",
    ethtxid: receipt.transactionHash,
    ...paymentProofOptions(intent, intent.mintSource?.receiptLogIndex),
  };
  // will be auto filled based on ethtxid eth-proof
  const assetMap = null;
  console.log("assetAllocationMint", {
    assetOpts,
    txOpts,
    assetMap,
    utxoAddress: transfer.utxoAddress,
    feeRate,
    fundingAccount: transfer.utxoXpub,
  });
  const res = await syscoinInstance.assetAllocationMint(
    assetOpts,
    txOpts,
    assetMap,
    transfer.utxoAddress,
    feeRate,
    transfer.utxoXpub
  );
  if (!res) {
    dispatch(
      addLog(
        ETH_TO_SYS_TRANSFER_STATUS.MINT_SYSX,
        "Unable to mint SYSX: insufficient SYS for fees",
        res
      )
    );
    return Promise.reject(
      new Error("Unable to mint SYSX: insufficient SYS for fees")
    );
  }
  console.log("assetAllocationMint received", {
    res,
  });
  const transaction = await exportPsbtWithPrevouts(res.psbt, res.assets);
  await verifyTransferSigningIntent(intent);
  const mintSysxTransactionReceipt = await sendUtxoTransaction(transaction, intent.utxoXpub);
  dispatch(
    addLog(
      ETH_TO_SYS_TRANSFER_STATUS.MINT_SYSX,
      "Mint SYSX",
      mintSysxTransactionReceipt
    )
  );
};

const burnSysxToSys = async (
  transfer: ITransfer,
  syscoinInstance: syscoin,
  dispatch: Dispatch<TransferActions>,
  sendUtxoTransaction: SendUtxoTransaction
) => {
  let transaction = null;

  try {
    transaction = await burnSysx(
      syscoinInstance,
      transfer.amount,
      SYSX_ASSET_GUID,
      transfer.utxoAddress!,
      transfer.utxoXpub!,
      ""
    );
  } catch (e) {
    captureException(e);
    console.error("Unable to burn SYSX", e);
    dispatch(
      addLog(
        ETH_TO_SYS_TRANSFER_STATUS.BURN_SYSX,
        "Unable to burn SYSX",
        e
      )
    );
    return Promise.reject(new Error("Unable to burn SYSX"));
  }

  const burnSysxTransactionReceipt = await sendUtxoTransaction(transaction, transfer.utxoXpub);
  dispatch(
    addLog(
      ETH_TO_SYS_TRANSFER_STATUS.BURN_SYSX,
      "Burn SYSX",
      burnSysxTransactionReceipt
    )
  );
};

const runWithNevmToSysStateMachine = async (
  transfer: ITransfer,
  web3: Web3,
  syscoinInstance: syscoin,
  sendUtxoTransaction: SendUtxoTransaction,
  dispatch: Dispatch<TransferActions>,
  confirmTransaction: (
    chain: "nevm" | "utxo",
    transactionHash: string,
    duration?: number,
    confirmations?: number
  ) => Promise<utils.BlockbookTransactionBTC | TransactionReceipt>,
  erc20Manager: ReturnType<typeof useErc20ManagerContract>,
  switchToUtxo?: () => Promise<string>
) => {
  assertMatchingPaymentAddress(transfer.utxoXpub, transfer.utxoAddress);
  switch (transfer.status) {
    case "freeze-burn-sys": {
      const intent = await verifyTransferSigningIntent(transfer);
      assertReturnSigningVault(intent, erc20Manager.options.address, await web3.eth.getChainId());
      return freezeAndBurn(erc20Manager, transfer, dispatch);
    }
    case "confirm-freeze-burn-sys": {
      return confirmFreezeAndBurnSys(transfer, confirmTransaction, dispatch);
    }
    case "mint-sysx": {
      return mintSysx(transfer, syscoinInstance, dispatch, sendUtxoTransaction);
    }

    case "confirm-mint-sysx": {
      const { tx } = transfer.logs.find((log) => log.status === "mint-sysx")
        ?.payload.data;
      const transactionRaw = await confirmTransaction("utxo", tx, 0, 0);
      if (!transactionRaw) {
        return;
      }
      break;
    }

    case "burn-sysx": {
      return burnSysxToSys(
        transfer,
        syscoinInstance,
        dispatch,
        sendUtxoTransaction
      );
    }

    case "finalizing": {
      const transactionLog = transfer.logs.find(
        (log) => log.status === "burn-sysx"
      );
      const txId = transactionLog?.payload.data.tx;
      const transaction = await confirmTransaction("utxo", txId);
      dispatch(
        addLog(COMMON_STATUS.FINALIZING, "Transaction Receipt", {
          transaction,
        })
      );
      break;
    }

    case "switch": {
      if (!switchToUtxo) {
        return Promise.reject("NEVM to SYS: Switch function not provided");
      }

      const utxoAddress = await switchToUtxo();

      dispatch(
        addLog("switch", "Address", {
          address: utxoAddress,
        })
      );
      break;
    }

    default:
      return;
  }
};

export default runWithNevmToSysStateMachine;
