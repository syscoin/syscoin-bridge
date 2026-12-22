import {
  ETH_TO_SYS_TRANSFER_STATUS, ITransfer, SYS_TO_ETH_TRANSFER_STATUS,
} from "@contexts/Transfer/types";
import { getUtxoBlockbookUrl } from "utils/syscoin-urls";
import { isP2mrPaymentAddress, matchesPaymentCommitment } from "utils/utxo-account";

// Display-order genesis hashes from Core's CMainParams and CTestNetParams.
const mainnetGenesis = "0000022642db0346b6e01c2a397471f4f12e65d4f4251ec96c1f85367a61a7ab";
const testnetGenesis = "0000066e1a6b9cfeac8295dce0cc8d9170690a74bc4878cf8a0b412554f5c222";

export class BridgeActivationError extends Error {
  constructor(public readonly statusCode: 422 | 503, message: string) {
    super(message);
    this.name = "BridgeActivationError";
    Object.setPrototypeOf(this, BridgeActivationError.prototype);
  }
}

/** Core computes both rules for the block after backend.blocks in a single snapshot. */
export async function getBridgeActivation() {
  let info;
  try {
    const response = await fetch(`${getUtxoBlockbookUrl()}/api/v2/`, {
      cache: "no-store",
      headers: { Accept: "application/json", "Cache-Control": "no-cache" },
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error();
    info = await response.json();
  } catch {
    throw new BridgeActivationError(503, "Unable to verify current Syscoin bridge rules. Please retry.");
  }

  const backend = info?.backend;
  const rules = backend?.p2mr;
  const isTestnet = process.env.IS_TESTNET === "true";
  if (backend?.error || info?.blockbook?.inSync === false || info?.blockbook?.initialSync === true ||
      !Number.isSafeInteger(backend?.blocks) || backend.blocks < 0 ||
      (backend.headers !== undefined && backend.headers !== backend.blocks) ||
      !Number.isSafeInteger(rules?.nextBlockHeight) || rules.nextBlockHeight !== backend.blocks + 1 ||
      typeof rules.preparationActive !== "boolean" || typeof rules.bridgeRequiresP2MR !== "boolean" ||
      (rules.bridgeRequiresP2MR && !rules.preparationActive)) {
    throw new BridgeActivationError(503, "Syscoin Blockbook has no verified next-block bridge rules. Please retry.");
  }
  if (rules.genesisHash !== (isTestnet ? testnetGenesis : mainnetGenesis)) {
    throw new BridgeActivationError(503, "Syscoin Blockbook genesis does not match the bridge network.");
  }
  const paymentProfile: "shrincs-sha256-v1" | "unavailable" = rules.preparationActive &&
      info?.blockbook?.inSync === true && backend.headers === backend.blocks &&
      backend.chain === (isTestnet ? "test" : "main") &&
      rules.shrincsPaymentActive === true && rules.paymentSignatureSuite === "shrincs-sha256-v1"
    ? "shrincs-sha256-v1"
    : "unavailable";
  return {
    isTestnet,
    genesisHash: isTestnet ? testnetGenesis : mainnetGenesis,
    paymentProfile,
    ...(paymentProfile === "shrincs-sha256-v1" && {
      paymentStatus: { chain: backend.chain, blocks: backend.blocks, p2mr: rules },
    }),
    bridgeActivationHeight: rules.bridgeActivationHeight as number | undefined,
    nevmStartHeight: rules.nevmStartHeight as number | undefined,
    nextBlockHeight: rules.nextBlockHeight as number,
    preparationActive: rules.preparationActive as boolean,
    bridgeRequiresP2MR: rules.bridgeRequiresP2MR as boolean,
  };
}

export async function checkBridgeDepositAccount(transfer: Pick<ITransfer, "utxoAddress" | "utxoXpub">) {
  const rules = await getBridgeActivation();
  const payment = isP2mrPaymentAddress(transfer.utxoAddress, rules.isTestnet);
  if (rules.bridgeRequiresP2MR && (!payment || transfer.utxoXpub !== transfer.utxoAddress)) {
    throw new BridgeActivationError(422, "New bridge deposits require a native P2MR single-address Syscoin account.");
  }
  if (payment && !rules.preparationActive) {
    throw new BridgeActivationError(422, "P2MR payments are not active on the selected Syscoin network.");
  }
  if (payment && rules.paymentProfile === "unavailable") {
    throw new BridgeActivationError(503, "Unable to verify the active P2MR payment suite.");
  }
  return rules;
}

// The fee payer is independent of the mint destination, including sponsored mints.
export async function checkBridgeMintPayout(transfer: Pick<ITransfer, "utxoAddress" | "paymentCommitment">) {
  const rules = await getBridgeActivation();
  if (rules.bridgeRequiresP2MR && (!isP2mrPaymentAddress(transfer.utxoAddress, rules.isTestnet) ||
      !matchesPaymentCommitment(transfer.utxoAddress, transfer.paymentCommitment))) {
    throw new BridgeActivationError(422, "Legacy SYSX mints closed at activation. The mint requires a P2MR payment commitment.");
  }
  if (!rules.bridgeRequiresP2MR && transfer.paymentCommitment) {
    throw new BridgeActivationError(422, "P2MR SYSX mints have not activated.");
  }
  return rules;
}

export const isBridgeDepositSigningStep = (transfer: Pick<ITransfer, "type" | "status">) =>
  transfer.type === "sys-to-nevm"
    ? transfer.status === SYS_TO_ETH_TRANSFER_STATUS.BURN_SYS || transfer.status === SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX
    : transfer.status === ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS;
