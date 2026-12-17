import { useNEVM } from "@contexts/ConnectedWallet/NEVMProvider";
import { getFramePins, sameFramePins } from "utils/frame-mode";
import { useConstants } from "@contexts/useConstants";
import { sendFrame } from "../frame-wallet";
import { freezeSubmissionHash, readPendingFreezeBurn, submitFreezeBurn } from '../pending-freeze-burn';
import { ITransfer } from "@contexts/Transfer/types";
import { useWeb3 } from "../context/Web";
import { useMutation } from "react-query";
import { toWei } from "web3-utils";
import { useErc20ManagerContract } from "./useErc20ManagerContract";
import { DEFAULT_GAS_LIMIT } from "@constants";
import { assertReturnSigningVault, verifyTransferSigningIntent } from "../transfer-signing-intent";

import { returnFreezeMethod } from "utils/bridge-payment";

export const useFreezeAndBurn = (transfer: ITransfer) => {
  const erc20ManagerContract = useErc20ManagerContract();
  const web3 = useWeb3();
  const { constants } = useConstants();
  const { frameWallet } = useNEVM();
  const mutation = useMutation(["freezeAndBurn", transfer.id], {
    mutationFn: async () => {
      const intent = await verifyTransferSigningIntent(transfer);
      const frame = getFramePins(constants);
      if (!sameFramePins(frame, intent.frame)) throw new Error("The bridge signing mode changed. Reload and reconnect.");
      return submitFreezeBurn(transfer, async () => {
        if (frame) {
          const checked = await verifyTransferSigningIntent(intent);
          assertReturnSigningVault(checked, erc20ManagerContract.options.address, await web3.eth.getChainId());
          return () => sendFrame(frameWallet, frame, checked.nevmAddress, { action: "deposit", intent: checked });
        }
        const amount = toWei(intent.amount.trim(), "ether");

        const method = returnFreezeMethod(erc20ManagerContract, amount, intent);

        const gasPrice = await web3.eth.getGasPrice();

        const gas = await method
          .estimateGas({
            value: amount,
          })
          .catch((error: Error) => {
            console.error("Estimate gas error", error);
            return DEFAULT_GAS_LIMIT;
          });

        const checked = await verifyTransferSigningIntent(intent);
        if (checked.frame) throw new Error("The bridge signing mode changed. Reload and reconnect.");
        assertReturnSigningVault(checked, erc20ManagerContract.options.address, await web3.eth.getChainId());
        return () => new Promise<string>((resolve, reject) => {
          method
            .send({
              from: intent.nevmAddress,
              gas,
              value: amount,
              gasPrice,
            })
            .once("transactionHash", (hash: string | any) => {
              // Handle both string and object formats
              const txHash = transfer.version === "v2" ? freezeSubmissionHash(hash)
                : typeof hash === "string" ? hash : hash?.hash;

              if (!txHash) {
                reject("The freeze-and-burn transaction did not return a hash");
                console.error("freeze and burn failed", hash);
              } else {
                resolve(txHash);
              }
            })
            .on("error", (error: { message: string }) => {
              if (transfer.version === "v1" && /might still be mined/.test(error.message)) {
                resolve("");
              } else {
                console.error(error);
                reject(transfer.version === "v2" ? error : error.message);
              }
            });
        });
      });
    },
  });
  return { ...mutation, pendingHash: transfer.version === "v2" ? readPendingFreezeBurn(transfer.id) : undefined };
};
