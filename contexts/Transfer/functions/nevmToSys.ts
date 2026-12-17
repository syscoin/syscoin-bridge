import { verifyTransferSigningIntent } from "components/Bridge/transfer-signing-intent";
import { Dispatch } from "react";
import { TransactionReceipt } from "web3-core";
import { SYSX_ASSET_GUID } from "../constants";
import { addLog, TransferActions } from "../store/actions";
import { COMMON_STATUS, ETH_TO_SYS_TRANSFER_STATUS, ITransfer } from "../types";
import { syscoin, utils } from "syscoinjs-lib";
import { SendUtxoTransaction } from "@contexts/ConnectedWallet/Provider";
import burnSysx from "./burnSysx";
import { exportPsbtWithPrevouts } from "utils/psbt-prevouts";
import { assertMatchingPaymentAddress } from "utils/utxo-account";
import { captureException } from "@sentry/nextjs";

const ERROR_MESSAGE_EVM_ONLY =
  "Method only available when connected on EVM chains";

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
  if (intent.frame || intent.paymentCommitment) throw new Error("Use the Frame bridge to mint a P2MR deposit.");
  if (intent.mintSourceHash && intent.mintSourceHash !== receipt.transactionHash.toLowerCase()) {
    throw new Error("Mint source changed. Refresh the transfer.");
  }

  const feeRate = new utils.BN(10);
  const txOpts = { rbf: true };
  // web3 URL + ID and nevm burn txid
  const assetOpts = {
    web3url: process.env.NEXT_PUBLIC_NEVM_RPC_URL || "https://rpc.syscoin.org",
    ethtxid: receipt.transactionHash,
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
  syscoinInstance: syscoin,
  sendUtxoTransaction: SendUtxoTransaction,
  dispatch: Dispatch<TransferActions>,
  confirmTransaction: (
    chain: "nevm" | "utxo",
    transactionHash: string,
    duration?: number,
    confirmations?: number
  ) => Promise<utils.BlockbookTransactionBTC | TransactionReceipt>,
  switchToUtxo?: () => Promise<string>
) => {
  assertMatchingPaymentAddress(transfer.utxoXpub, transfer.utxoAddress);
  switch (transfer.status) {
    case "freeze-burn-sys":
      throw new Error("Legacy deposits are closed. Recover an existing deposit with its transaction hash.");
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
