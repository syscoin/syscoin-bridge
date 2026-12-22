import { hasFrameProofSupport } from "utils/frame-sdk";
import { configuredFramePins, type FramePins } from "utils/frame-mode";
import { assertFrameTransfer } from "utils/frame-transfer";
import { BridgeActivationError, getBridgeActivation } from "./bridge-activation";
import { checkReturnDepositFormat } from "./vault-activation";
import web3 from "utils/get-web3";
import type { ITransfer } from "@contexts/Transfer/types";

type BridgeRules = Awaited<ReturnType<typeof getBridgeActivation>>;

export async function checkFrameReadiness(
  transfer: ITransfer,
  current?: BridgeRules,
  verifiedVault?: Awaited<ReturnType<typeof checkReturnDepositFormat>>
) {
  const frame = configuredFramePins();
  const rules = current ?? await getBridgeActivation();
  if (!frame) {
    if (rules.bridgeRequiresP2MR) {
      throw new BridgeActivationError(503, "The active P2MR bridge requires a configured NEVM Frame deployment.");
    }
    if (transfer.type === "nevm-to-sys" && transfer.paymentCommitment) {
      throw new BridgeActivationError(422, "P2MR return deposits require NEVM Frames at the P2MR cutoff.");
    }
    return undefined;
  }
  checkFrameAccount(transfer, frame);
  return checkFrameDeployment(frame, rules, verifiedVault);
}

function checkFrameAccount(transfer: ITransfer, frame: FramePins) {
  try {
    assertFrameTransfer(transfer, frame);
  } catch {
    throw new BridgeActivationError(422, "Frame transfers require a P2MR payment account on this network.");
  }
}

// Once SYSX has minted, conversion spends only Syscoin UTXOs. Keep the Frame
// account binding and current UTXO rules even while new deposits are paused.
export function checkFrameConversion(transfer: ITransfer, rules?: BridgeRules) {
  const frame = configuredFramePins();
  if (!frame) return undefined;
  checkFrameAccount(transfer, frame);
  if (!rules?.paymentStatus) {
    throw new BridgeActivationError(503, "Unable to verify the active P2MR payment suite.");
  }
  checkFrameProfile(frame, rules);
  return frame;
}

function checkFrameProfile(frame: FramePins, rules: BridgeRules) {
  // Core and the SDK accept proof of a native deposit only at this proxy on both networks.
  if (frame.vault.toLowerCase() !== "0x28bd37c0926575f2568ea8f297c0745ef16174ab") {
    throw new BridgeActivationError(503, "The configured Frame vault does not match the Syscoin bridge vault.");
  }
  const expectedGenesis = frame.chainId === 57
    ? "0x2112327cad6deec6ada8bd7e5d33d263b57742a8495f3b641faa326b55b1c666"
    : "0x5fb22cd4425cea75d2ddaf5fbafb247bb682f407575c599d954b811214c3617c";
  if (frame.genesisHash !== expectedGenesis) {
    throw new BridgeActivationError(503, "The NEVM genesis does not match the selected Frame network.");
  }
  if (!rules.bridgeRequiresP2MR || rules.paymentProfile !== "shrincs-sha256-v1") {
    throw new BridgeActivationError(503, "The bridge is waiting for the active P2MR payment profile.");
  }
}

export async function checkFrameDeployment(
  frame: FramePins,
  rules: BridgeRules,
  verifiedVault?: Awaited<ReturnType<typeof checkReturnDepositFormat>>
) {
  checkFrameProfile(frame, rules);
  if (!hasFrameProofSupport()) {
    throw new BridgeActivationError(503, "The bridge is waiting for the Frame and P2MR software and activation.");
  }
  const vault = verifiedVault ?? await checkReturnDepositFormat(rules);
  try {
    // checkReturnDepositFormat verified this exact tip against Core and p2mrActivationBlock().
    const tip = rules.nextBlockHeight - Number(rules.nevmStartHeight);
    const genesis = await web3.eth.getBlock(0, false);
    if (vault.chainId !== frame.chainId || vault.address.toLowerCase() !== frame.vault ||
        genesis?.number !== 0 || genesis?.hash?.toLowerCase() !== frame.genesisHash || !Number.isSafeInteger(tip) || tip < 0) throw new Error();
    const read = (selector: string) => web3.eth.call({ to: frame.vault, data: web3.eth.abi.encodeFunctionSignature(selector) }, tip);
    const [active, paused, guid, relay, manager] = await Promise.all([
      read("frameDepositsOnly()"), read("paused()"), read("SYSAssetGuid()"), read("trustedRelayerContract()"),
      web3.eth.call({ to: frame.relay, data: web3.eth.abi.encodeFunctionSignature("syscoinVaultManager()") }, tip),
    ]);
    const word = (value: string) => "0x" + value.slice(2).padStart(64, "0");
    if (active !== word("0x1") || paused !== word("0x0") || guid !== word("0x1e240") ||
        relay.toLowerCase() !== word(frame.relay) || manager.toLowerCase() !== word(frame.vault)) throw new Error();
  } catch {
    throw new BridgeActivationError(503, "Unable to confirm the active Frame vault on the selected NEVM chain.");
  }
  return frame;
}
