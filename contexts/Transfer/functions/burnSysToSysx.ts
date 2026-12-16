import { syscoin, utils as syscoinUtils } from "syscoinjs-lib";
import { MIN_AMOUNT } from "@constants";
import { formatSyscoinBaseUnits, toSyscoinBaseUnits } from "utils/syscoin-amount";
import { isP2mrPaymentAddress } from "utils/utxo-account";
import { exportPsbtWithPrevouts } from "utils/psbt-prevouts";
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
  const nativeInputCount = () => Array.isArray(snapshot) &&
    snapshot.every(coin => coin?.address === fundingAccount && !coin.assetInfo) ? snapshot.length : 0;

  const build = async (value: bigint) => {
    const quote = await syscoinInstance.syscoinBurnToAssetAllocation(
      { ...txOpts }, assetMap(value), sysAddress, feeRate, fundingAccount, snapshot
    );
    if (!quote) throw new Error("Unable to create the SYS burn transaction");
    const count = nativeInputCount();
    if (!destination || !count) return quote;

    // Only the allocation can pay for the next step if the conversion uses
    // every coin and has no separate change. Never rule out a funded path
    // using that output alone. Smaller drafts must always cover both steps.
    if (value === requested && (sponsorAvailable || quote.psbt.txInputs.length !== count ||
        quote.psbt.txOutputs.length !== 2)) return quote;

    const { bitcoinjs } = syscoinUtils;
    const parent = bitcoinjs.Transaction.fromBuffer(quote.psbt.data.globalMap.unsignedTx.toBuffer());
    const allocations = require("syscointx-js").getAllocationsFromTx(parent);
    const allocation = allocations?.[0]?.values?.[0];
    const output = allocation && parent.outs[allocation.n];
    if (!output || String(allocations[0].assetGuid) !== SYSX_ASSET_GUID ||
        String(allocation.value) !== value.toString() ||
        !Buffer.from(output.script).equals(bitcoinjs.address.toOutputScript(sysAddress, syscoinInstance.network))) {
      throw new Error("Unable to check the SYSX output for the next step");
    }
    const burn = await syscoinInstance.assetAllocationBurn(
      { ethaddress: Buffer.from(destination.slice(2), "hex") }, { ...txOpts }, assetMap(value),
      sysAddress, feeRate, fundingAccount, [{
        txid: parent.getId(), vout: allocation.n, address: sysAddress, value: output.value.toString(),
        assetInfo: { assetGuid: SYSX_ASSET_GUID, value: value.toString() },
      }]
    );
    if (!burn?.psbt) throw new Error("Unable to check the SYSX burn fee");
    return quote;
  };

  const res = await build(requested).catch(async (original: unknown): Promise<never> => {
    if (!destination || !nativeInputCount()) throw original;
    let candidate = requested;
    let error = original;
    // Changing the amount can change its encoded size. Show only an amount
    // the unsigned builder actually accepts, never a subtraction alone.
    for (let attempt = 0; attempt < 3; attempt++) {
      const failure = error as { code?: string; shortfall?: unknown } | null;
      if (failure?.code !== "INSUFFICIENT_FUNDS" || !syscoinUtils.BN.isBN(failure.shortfall)) break;
      const shortfall = BigInt(String(failure.shortfall));
      if (shortfall <= BigInt(0)) break;
      candidate -= shortfall;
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
