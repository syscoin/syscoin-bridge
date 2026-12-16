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
  destination?: string
) => {
  const feeRate = new syscoinUtils.BN(WALLET_BURN_FEE_RATE);
  const txOpts = { rbf: true, ...(paymentStatus && { shrincsPayment: { status: paymentStatus, addresses: [fundingAccount] } }) };
  const requested = BigInt(toSyscoinBaseUnits(amount));
  // Retain the same funding read the SDK would make, only for the selected
  // SHRINCS address. A failed build can then be retried locally as a preview.
  const preview = paymentStatus && fundingAccount === sysAddress && isP2mrPaymentAddress(fundingAccount) &&
    destination && /^0x[0-9a-f]{40}$/i.test(destination);
  const snapshot = preview ? await syscoinUtils.fetchBackendUTXOS(syscoinInstance.blockbookURL, fundingAccount) : undefined;
  if (preview && !snapshot) throw new Error("Unable to load the selected payment address.");
  const assetMap = (value: bigint) => new Map([[SYSX_ASSET_GUID, {
    changeAddress: sysAddress,
    outputs: [{ value: new syscoinUtils.BN(value.toString()), address: sysAddress }],
  }]]);
  const build = (value: bigint) => syscoinInstance.syscoinBurnToAssetAllocation(
    { ...txOpts }, assetMap(value), sysAddress, feeRate, fundingAccount, snapshot
  );

  const res = await build(requested).catch(async (original: unknown): Promise<never> => {
    // Restrict the preview to native inputs at this witness address. Legacy
    // inputs could cause PSBT construction to fetch previous transactions.
    if (!destination || !Array.isArray(snapshot) || !snapshot.length ||
        !snapshot.every(coin => coin?.address === fundingAccount && !coin.assetInfo)) throw original;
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
        const quote = await build(candidate);
        // The next wallet-funded burn must also fit. Price it using only the
        // projected SYSX output and this transfer’s destination, never a sponsor.
        const { bitcoinjs } = syscoinUtils;
        const parent = bitcoinjs.Transaction.fromBuffer(quote.psbt.data.globalMap.unsignedTx.toBuffer());
        const allocations = require("syscointx-js").getAllocationsFromTx(parent);
        const allocation = allocations?.[0]?.values?.[0];
        const output = allocation && parent.outs[allocation.n];
        if (!output || String(allocations[0].assetGuid) !== SYSX_ASSET_GUID ||
            String(allocation.value) !== candidate.toString() ||
            !Buffer.from(output.script).equals(bitcoinjs.address.toOutputScript(sysAddress, syscoinInstance.network))) break;
        const burn = await syscoinInstance.assetAllocationBurn(
          { ethaddress: Buffer.from(destination.slice(2), "hex") }, { ...txOpts }, assetMap(candidate),
          sysAddress, feeRate, fundingAccount, [{
            txid: parent.getId(), vout: allocation.n, address: sysAddress, value: output.value.toString(),
            assetInfo: { assetGuid: SYSX_ASSET_GUID, value: candidate.toString() },
          }]
        );
        if (!burn?.psbt) break;
      } catch (next) {
        error = next;
        continue;
      }
      throw new SmallerNativeConversion(fundingAccount, formatSyscoinBaseUnits(candidate.toString()));
    }
    throw original;
  });
  if (!res) {
    throw new Error("Unable to create the SYS burn transaction");
  }
  return exportPsbtWithPrevouts(res.psbt, res.assets);
};

export default burnSysToSysx;
