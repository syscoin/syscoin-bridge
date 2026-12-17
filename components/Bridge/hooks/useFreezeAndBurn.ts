import { FRAME_CLIENT_REQUIRED, hasFrameProofSupport } from "utils/frame-sdk";
import { useNEVM } from "@contexts/ConnectedWallet/NEVMProvider";
import { getFramePins, sameFramePins } from "utils/frame-mode";
import { useConstants } from "@contexts/useConstants";
import { sendFrame } from "../frame-wallet";
import { readPendingFreezeBurn, submitFreezeBurn } from "../pending-freeze-burn";
import { ITransfer } from "@contexts/Transfer/types";
import { useWeb3 } from "../context/Web";
import { useMutation } from "react-query";
import { useErc20ManagerContract } from "./useErc20ManagerContract";
import { assertReturnSigningVault, verifyTransferSigningIntent } from "../transfer-signing-intent";

export const useFreezeAndBurn = (transfer: ITransfer) => {
  const erc20ManagerContract = useErc20ManagerContract();
  const web3 = useWeb3();
  const { constants } = useConstants();
  const { frameWallet } = useNEVM();
  const mutation = useMutation(["freezeAndBurn", transfer.id], {
    mutationFn: async () => {
      const frame = getFramePins(constants);
      if (frame && !hasFrameProofSupport()) throw new Error(FRAME_CLIENT_REQUIRED);
      const intent = await verifyTransferSigningIntent(transfer);
      if (!frame || intent.bridgeRequiresP2MR !== true || !sameFramePins(frame, intent.frame)) {
        throw new Error("The bridge signing mode changed. Reload and reconnect.");
      }
      return submitFreezeBurn(transfer, async () => {
        const checked = await verifyTransferSigningIntent(intent);
        if (checked.bridgeRequiresP2MR !== true) throw new Error("The bridge signing mode changed. Reload and reconnect.");
        assertReturnSigningVault(checked, erc20ManagerContract.options.address, await web3.eth.getChainId());
        return () => sendFrame(frameWallet, frame, checked.nevmAddress, { action: "deposit", intent: checked });
      });
    },
  });
  return { ...mutation, pendingHash: transfer.version === "v2" ? readPendingFreezeBurn(transfer.id) : undefined };
};
