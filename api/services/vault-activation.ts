import { ERC20_MANAGER_CONTRACT_ADDRESS } from "@constants";
import { getSyscoinChainId } from "utils/network-config";
import web3 from "utils/get-web3";
import { BridgeActivationError, getBridgeActivation } from "./bridge-activation";

type CoreRules = Awaited<ReturnType<typeof getBridgeActivation>>;

/** Both selectors must stop at the same inclusion height even if wallet approval spans the fork. */
export async function checkReturnDepositFormat(rules: CoreRules, payment: boolean) {
  const activation = rules.bridgeActivationHeight;
  const start = rules.nevmStartHeight;
  if (activation === undefined || !Number.isSafeInteger(activation) || activation < 0 ||
      start === undefined || !Number.isSafeInteger(start) || start < 0 ||
      (activation > 0 && activation < start) || rules.nextBlockHeight < start ||
      rules.bridgeRequiresP2MR !== (activation > 0 && rules.nextBlockHeight >= activation)) {
    throw new BridgeActivationError(503, "Unable to verify the Core return-deposit activation schedule.");
  }
  if (!ERC20_MANAGER_CONTRACT_ADDRESS) throw new BridgeActivationError(503, "The return-deposit vault is not configured.");

  let tip: number;
  let cutoff: bigint;
  try {
    const [chainId, height] = await Promise.all([web3.eth.getChainId(), web3.eth.getBlockNumber()]);
    if (chainId !== getSyscoinChainId(rules.isTestnet) || !Number.isSafeInteger(height) || height < 0) throw new Error();
    tip = height;
    const encoded = await web3.eth.call({
      to: ERC20_MANAGER_CONTRACT_ADDRESS,
      data: web3.eth.abi.encodeFunctionSignature("p2mrActivationBlock()"),
    }, tip);
    if (!/^0x[0-9a-f]{64}$/i.test(encoded)) throw new Error();
    cutoff = BigInt(encoded);
  } catch {
    throw new BridgeActivationError(503, "Unable to verify the configured NEVM vault activation. Please retry.");
  }
  const nextExecution = BigInt(tip) + BigInt(1);
  if (nextExecution !== BigInt(rules.nextBlockHeight) - BigInt(start) + BigInt(1)) {
    throw new BridgeActivationError(503, "Syscoin and NEVM have different next-block heights. Please retry.");
  }
  const expectedCutoff = activation === 0 ? BigInt(0) : BigInt(activation) - BigInt(start) + BigInt(1);
  if (cutoff !== expectedCutoff) {
    throw new BridgeActivationError(503, "The vault and Syscoin return-deposit activation schedules disagree.");
  }
  const vaultRequiresPayment = cutoff !== BigInt(0) && nextExecution >= cutoff;
  if (payment !== vaultRequiresPayment) {
    throw new BridgeActivationError(422, payment ? "Commitment return deposits have not activated." :
      "Legacy return deposits have retired. Select a native payment account.");
  }
  // A deposit's roots can first fund a claim in the following Core block.
  if (!payment && nextExecution + BigInt(1) === cutoff) {
    throw new BridgeActivationError(422, "Too late to claim a new legacy deposit. Wait for activation and use a P2MR payment account.");
  }
  return { address: ERC20_MANAGER_CONTRACT_ADDRESS, chainId: getSyscoinChainId(rules.isTestnet) };
}
