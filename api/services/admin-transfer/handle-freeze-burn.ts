import { AddFreezeAndBurnLogRequestPayload } from "api/types/admin/transfer/add-log";
import dbConnect from "lib/mongodb";
import { NextApiResponse } from "next";
import TransferModel from "models/transfer";
import Web3 from "web3";
import {
  COMMON_STATUS,
  ETH_TO_SYS_TRANSFER_STATUS,
  ITransferLog,
} from "@contexts/Transfer/types";
import { validateTransactionReceipt } from "./validate-relay-contract-receipt";
import { ERC20_MANAGER_CONTRACT_ADDRESS } from "@constants";
import { getVerifiedFreezeBurnReceipt } from "../sponsor-utxo-eligibility";
import { saveTransferSourceLogs } from "./history-evidence";

export const handleFreezeBurn = async (
  transferId: string,
  payload: AddFreezeAndBurnLogRequestPayload,
  res: NextApiResponse
) => {
  await dbConnect();
  const transfer = await TransferModel.findOne({ id: transferId }).select("+historyEvidence");
  if (!transfer) {
    return res.status(404).json({ message: "Transfer not found" });
  }

  const { txHash, clearAll } = payload;

  try {
    const receipt = transfer.paymentCommitment
      ? await getVerifiedFreezeBurnReceipt(transfer, txHash)
      : await validateTransactionReceipt(new Web3(process.env.NEVM_RPC_URL!), txHash, ERC20_MANAGER_CONTRACT_ADDRESS!);

    if (clearAll) {
      transfer.logs = transfer.logs.filter(
        (log) =>
          !(
            log.status === ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS ||
            log.status === ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_FREEZE_BURN_SYS
          )
      );
    }

    const freezeBurnLog: ITransferLog = {
      payload: {
        data: {
          hash: receipt.transactionHash,
          ...("freezeLogIndex" in receipt && { freezeLogIndex: receipt.freezeLogIndex }),
          ...("userOpHash" in receipt && { userOpHash: receipt.userOpHash }),
        },
        message: "Freeze and Burn SYS",
        previousStatus: COMMON_STATUS.INITIALIZE,
      },
      status: ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS,
      date: Date.now(),
    };

    transfer.logs.push(freezeBurnLog);

    const confirmLog: ITransferLog = {
      status: ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_FREEZE_BURN_SYS,
      payload: {
        data: receipt,
        message: "Confirm NEVM Transaction",
        previousStatus: ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS,
      },
      date: Date.now(),
    };

    transfer.logs.push(confirmLog);

    return await saveTransferSourceLogs(transfer, res);
  } catch (e) {
    if (e instanceof Error) {
      return res.status(400).json({ message: e.message });
    }

    return res.status(500).json({
      message: "Unknown error",
    });
  }
};
