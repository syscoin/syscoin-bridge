import type { ITransfer } from "@contexts/Transfer/types";
import { SYSX_ASSET_GUID, WALLET_BURN_FEE_RATE } from "@contexts/Transfer/constants";
import { Network, UTXOTransaction, utils as syscoinUtils } from "syscoinjs-lib";
import { toSyscoinBaseUnits } from "./syscoin-amount";
import { equalBytes } from "./psbt-prevouts";
import { isP2mrPaymentAddress } from "./utxo-account";
import { nevmRecipientBytes } from "./nevm-recipient";

const { bufferUtils, coinSelect } = require("syscointx-js");
type TxOutput = { script: Uint8Array; value: bigint };
type Allocation = { assetGuid: string; values: { n: number; value: { toString(): string } }[] };

// The burn builder can silently choose the SYSX-to-SYS format when handed an
// empty destination. Check the serialized transaction before a signing prompt.
export function assertOutboundBurnPayload(
  psbt: ReturnType<typeof syscoinUtils.importPsbtFromJson>["psbt"],
  transfer: Pick<ITransfer, "nevmAddress" | "amount">
): number {
  const raw = syscoinUtils.bitcoinjs.Transaction.fromBuffer(psbt.data.globalMap.unsignedTx.toBuffer());
  return assertSerializedOutboundBurn(raw, transfer);
}

export function assertSerializedOutboundBurn(
  raw: ReturnType<typeof syscoinUtils.bitcoinjs.Transaction.fromBuffer>,
  transfer: Pick<ITransfer, "nevmAddress" | "amount">
): number {
  const recipient = nevmRecipientBytes(transfer.nevmAddress);
  const { bitcoinjs } = syscoinUtils;
  const dataIndexes = raw.outs.flatMap((output: TxOutput, index: number) =>
    output.script[0] === bitcoinjs.opcodes.OP_RETURN ? [index] : []);
  if (raw.version !== 141 || dataIndexes.length !== 1) {
    throw new Error("Outbound burn must be a v141 NEVM burn");
  }
  if (raw.outs[dataIndexes[0]].value !== BigInt(0)) {
    throw new Error("Outbound burn outputs do not match this transfer");
  }
  const dataIndex = dataIndexes[0];
  const chunks = bitcoinjs.script.decompile(raw.outs[dataIndex].script);
  if (chunks?.length !== 2 || chunks[0] !== bitcoinjs.opcodes.OP_RETURN ||
      !(chunks[1] instanceof Uint8Array)) {
    throw new Error("Outbound burn payload is invalid");
  }
  let burn;
  try {
    burn = bufferUtils.deserializeAllocationBurn(Buffer.from(chunks[1]), true);
  } catch {
    throw new Error("Outbound burn payload is invalid");
  }
  const burned = (burn.allocation as Allocation[]).flatMap(asset =>
    asset.values.filter(output => output.n === dataIndex)
      .map(output => ({ asset: String(asset.assetGuid), value: output.value.toString() })));
  if (Buffer.from(burn.ethaddress).toString("hex") !== recipient.toString("hex") || burned.length !== 1 ||
      burned[0].asset !== SYSX_ASSET_GUID || burned[0].value !== toSyscoinBaseUnits(transfer.amount)) {
    throw new Error("Outbound burn amount or recipient does not match this transfer");
  }
  return dataIndex;
}

// The API arbitrates the selected outpoints across browsers. Independently bind
// the transaction Pali will receive to the amount, recipient, change and fee policy.
export function assertWalletBurnIntent(envelope: UTXOTransaction, transfer: Pick<ITransfer, "utxoAddress" | "utxoXpub" | "nevmAddress" | "amount">, network: Network) {
  const { bitcoinjs } = syscoinUtils;
  const { psbt } = syscoinUtils.importPsbtFromJson(envelope, network);
  const raw = bitcoinjs.Transaction.fromBuffer(psbt.data.globalMap.unsignedTx.toBuffer());
  const change: Uint8Array = bitcoinjs.address.toOutputScript(transfer.utxoAddress, network);
  const outputs: TxOutput[] = raw.outs;
  const dataIndex = assertSerializedOutboundBurn(raw, transfer);
  if (outputs.some((output, index) => index !== dataIndex && !equalBytes(change, output.script))) {
    throw new Error("Wallet burn outputs do not match this transfer");
  }
  let inputTotal = BigInt(0);
  const singleAddress = isP2mrPaymentAddress(transfer.utxoXpub);
  const inputs = psbt.txInputs.map((input: { hash: Uint8Array; index: number }, i: number) => {
    const metadata = psbt.data.inputs[i];
    const previous = bitcoinjs.Transaction.fromBuffer(metadata.nonWitnessUtxo);
    const output: TxOutput | undefined = previous.outs[input.index];
    if (!equalBytes(previous.getHash(), input.hash) || !output || (singleAddress && !equalBytes(change, output.script)) ||
        (metadata.sighashType !== undefined && metadata.sighashType !== 0 && metadata.sighashType !== 1) ||
        (metadata.witnessUtxo && (metadata.witnessUtxo.value !== output.value || !equalBytes(output.script, metadata.witnessUtxo.script)))) {
      throw new Error("Wallet burn input does not match its authorized prevout");
    }
    inputTotal += output.value;
    const isP2mr = output.script.length === 34 && output.script[0] === 0x52 && output.script[1] === 32;
    return { type: isP2mr ? "P2MR" : output.script[0] === 0 ? "BECH32" : "LEGACY" };
  });
  const fee = inputTotal - outputs.reduce((sum, output) => sum + output.value, BigInt(0));
  // Selection can omit an uneconomic change output and add its remainder to the fee.
  const changeOutput = { scriptPubKey: change };
  const vbytes = coinSelect.utils.transactionBytes(inputs, [...outputs, changeOutput]);
  const upperFee = BigInt(vbytes.toString()) * BigInt(WALLET_BURN_FEE_RATE) +
    BigInt(coinSelect.utils.dustThreshold(changeOutput).toString());
  if (fee < BigInt(0) || fee > upperFee) throw new Error("Wallet burn exceeds the transfer fee policy");
}
