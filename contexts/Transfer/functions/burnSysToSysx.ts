import { syscoin, utils as syscoinUtils } from "syscoinjs-lib";
import { MIN_AMOUNT } from "@constants";
import { formatSyscoinBaseUnits, toSyscoinBaseUnits } from "utils/syscoin-amount";
import { isP2mrPaymentAddress } from "utils/utxo-account";
import { equalBytes, exportPsbtWithPrevouts } from "utils/psbt-prevouts";
import { SYSX_ASSET_GUID, WALLET_BURN_FEE_RATE } from "../constants";

export class SmallerNativeConversion extends Error {
  constructor(readonly address: string, readonly suggested: string) {
    super("INSUFFICIENT_FUNDS");
    Object.setPrototypeOf(this, SmallerNativeConversion.prototype);
  }
}

export const burnSysToSysx = async (
  syscoinInstance: syscoin,
  amount: string,
  fundingAccount: string,
  sysAddress: string,
  paymentStatus?: object,
  destination?: string,
  sponsorAvailable = false
) => {
  const feeRate = new syscoinUtils.BN(WALLET_BURN_FEE_RATE);
  const txOpts = { rbf: true, ...(paymentStatus && { shrincsPayment: { status: paymentStatus, addresses: [fundingAccount] } }) };
  const requested = BigInt(toSyscoinBaseUnits(amount));
  // Retain the same funding read the SDK would make, only for the selected
  // SHRINCS address. Both steps can then be priced locally before signing.
  const preview = paymentStatus && fundingAccount === sysAddress && isP2mrPaymentAddress(fundingAccount) &&
    destination && /^0x[0-9a-f]{40}$/i.test(destination);
  const snapshot = preview ? await syscoinUtils.fetchBackendUTXOS(syscoinInstance.blockbookURL, fundingAccount) : undefined;
  if (preview && !snapshot) throw new Error("Unable to load the selected payment address.");
  const assetMap = (value: bigint) => new Map([[SYSX_ASSET_GUID, {
    changeAddress: sysAddress,
    outputs: [{ value: new syscoinUtils.BN(value.toString()), address: sysAddress }],
  }]]);
  // The SDK populates missing addresses when sanitizing an address query.
  // Restrict local retries to witness inputs that need no previous transaction fetch.
  const nativeInputs = () => Array.isArray(snapshot) && snapshot.length &&
    snapshot.every(coin => coin?.address === fundingAccount && !coin.assetInfo) ? snapshot : undefined;

  const shortfall = (error: unknown) => {
    const failure = error as { code?: string; shortfall?: unknown } | null;
    if (failure?.code !== "INSUFFICIENT_FUNDS" || !syscoinUtils.BN.isBN(failure.shortfall)) return;
    const gap = BigInt(String(failure.shortfall));
    if (gap > BigInt(0)) return gap;
  };
  let retryGap: bigint | undefined;

  const build = async (value: bigint) => {
    retryGap = undefined;
    const quote = await syscoinInstance.syscoinBurnToAssetAllocation(
      { ...txOpts }, assetMap(value), sysAddress, feeRate, fundingAccount, snapshot
    );
    if (!quote) throw new Error("Unable to create the SYS burn transaction");
    const inputs = nativeInputs();
    if (!destination || !inputs || (value === requested && sponsorAvailable)) return quote;

    const { bitcoinjs } = syscoinUtils;
    const parent = bitcoinjs.Transaction.fromBuffer(quote.psbt.data.globalMap.unsignedTx.toBuffer());
    const { coinSelect, getAllocationsFromTx } = require("syscointx-js");
    const allocations = getAllocationsFromTx(parent);
    const allocation = allocations?.[0]?.values?.[0];
    const output = allocation && parent.outs[allocation.n];
    const script = bitcoinjs.address.toOutputScript(sysAddress, syscoinInstance.network);
    if (!output || allocations.length !== 1 || allocations[0].values.length !== 1 ||
        String(allocations[0].assetGuid) !== SYSX_ASSET_GUID ||
        String(allocation.value) !== value.toString() || !equalBytes(output.script, script)) {
      throw new Error("Unable to check the SYSX output for the next step");
    }

    // A spare coin can cost more to spend than it contributes. Recreate the
    // selected address's post-conversion UTXOs and let the burn builder choose.
    const remaining = new Map<string, object>(inputs.map(coin => [
      `${String(coin.txId ?? coin.txid).toLowerCase()}:${Number(coin.vout)}`, coin,
    ]));
    for (const { hash, index } of parent.ins) {
      remaining.delete(`${Buffer.from(hash).reverse().toString("hex")}:${index}`);
    }
    const txid = parent.getId();
    const created = parent.outs.flatMap((out: { script: Uint8Array; value: bigint }, vout: number) =>
      equalBytes(out.script, script) ? [{
        txid, vout, address: sysAddress, value: out.value.toString(),
        ...(vout === allocation.n && { assetInfo: { assetGuid: SYSX_ASSET_GUID, value: value.toString() } }),
      }] : []);
    const project = (coins: object[]) => syscoinInstance.assetAllocationBurn(
      { ethaddress: Buffer.from(destination.slice(2), "hex") }, { ...txOpts }, assetMap(value),
      sysAddress, feeRate, fundingAccount, coins
    );
    const burn = await project([...created, ...Array.from(remaining.values())]).catch(async (error: unknown) => {
      const gap = shortfall(error);
      if (remaining.size && gap) {
        // A sub-dust remainder goes to fees. Allow room for spendable change,
        // but also try pricing just the created outputs if a spare is uneconomic.
        const change = { scriptPubKey: script };
        const dust = coinSelect.utils.dustThreshold(change);
        const changeCost = BigInt(String(dust.add(coinSelect.utils.outputBytes(change).mul(feeRate))));
        const step = output.value === BigInt(String(dust)) && gap < changeCost ? changeCost : gap;
        const alone = await project(created).then(() => undefined, shortfall);
        retryGap = alone && alone < step ? alone : step;
      }
      throw error;
    });
    if (!burn?.psbt) throw new Error("Unable to check the SYSX burn fee");
    return quote;
  };

  const res = await build(requested).catch(async (original: unknown): Promise<never> => {
    if (!destination || !nativeInputs()) throw original;
    let candidate = requested;
    let error = original;
    // Changing the amount can change its encoded size. Show only an amount
    // the unsigned builder actually accepts, never a subtraction alone.
    for (let attempt = 0; attempt < 3; attempt++) {
      const gap = retryGap ?? shortfall(error);
      if (!gap) break;
      candidate -= gap;
      if (candidate < BigInt(toSyscoinBaseUnits(MIN_AMOUNT.toString()))) break;
      try {
        await build(candidate);
      } catch (next) {
        error = next;
        continue;
      }
      throw new SmallerNativeConversion(fundingAccount, formatSyscoinBaseUnits(candidate.toString()));
    }
    throw original;
  });
  return exportPsbtWithPrevouts(res.psbt, res.assets);
};

export default burnSysToSysx;
