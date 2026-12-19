import { syscoin, utils as syscoinUtils } from "syscoinjs-lib";
import { MIN_AMOUNT } from "@constants";
import { formatSyscoinBaseUnits, toSyscoinBaseUnits } from "utils/syscoin-amount";
import { getUtxoAccountKind, isP2mrPaymentAddress, isValidSyscoinAddress } from "utils/utxo-account";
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
  walletFallback?: { paymentStatus?: object }
) => {
  const feeRate = new syscoinUtils.BN(WALLET_BURN_FEE_RATE);
  const txOpts = { rbf: true, ...(paymentStatus && { shrincsPayment: { status: paymentStatus, addresses: [fundingAccount] } }) };
  const requested = BigInt(toSyscoinBaseUnits(amount));
  const testnet = syscoinInstance.network.bech32 === "tsys";
  const single = fundingAccount === sysAddress && isP2mrPaymentAddress(fundingAccount, testnet);
  const hd = walletFallback && getUtxoAccountKind(fundingAccount, testnet) === "xpub";
  const preview = (hd || (single && (walletFallback || paymentStatus))) &&
    destination && /^0x[0-9a-f]{40}$/i.test(destination);
  if (walletFallback && (!preview || !isValidSyscoinAddress(sysAddress, testnet))) {
    throw new Error("Unable to verify the selected account and destination for both transfer fees.");
  }
  // The server prices v141 from the active payment policy. Local wallet
  // metadata still controls whether v139 can use the smaller SHRINCS estimate.
  const status = walletFallback?.paymentStatus ?? paymentStatus;
  const burnOpts = single && status && syscoinUtils.shrincsPaymentSuiteActive(syscoinInstance.network, status)
    ? { rbf: true, shrincsPayment: { status, addresses: [fundingAccount] } } : { rbf: true };
  const snapshot = preview ? await syscoinUtils.fetchBackendUTXOS(syscoinInstance.blockbookURL, fundingAccount) : undefined;
  if (preview && (!Array.isArray(snapshot) || snapshot.some(coin => !coin || (hd
    ? !isValidSyscoinAddress(coin.address, testnet)
    : coin.address && coin.address !== fundingAccount)))) {
    throw new Error("Unable to verify the funding outputs for both transfer fees. Refresh and try again.");
  }
  const assetMap = (value: bigint) => new Map([[SYSX_ASSET_GUID, {
    changeAddress: sysAddress,
    outputs: [{ value: new syscoinUtils.BN(value.toString()), address: sysAddress }],
  }]]);
  // The registered wallet can carry SYSX through v139, but cannot spend
  // other assets. Keep those out of both quotes, including their native value.
  const inputs = Array.isArray(snapshot)
    ? snapshot.filter(coin => !coin.assetInfo || coin.assetInfo.assetGuid === SYSX_ASSET_GUID)
    : undefined;
  if (inputs && !inputs.length) throw new Error("INSUFFICIENT_FUNDS");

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
      { ...txOpts }, assetMap(value), sysAddress, feeRate, fundingAccount, inputs ?? snapshot
    );
    if (!quote) throw new Error("Unable to create the SYS burn transaction");
    // A sponsor output cannot be reserved until the later SYSX burn.
    // Price the wallet fallback before committing funds to the conversion.
    if (!destination || !inputs) return quote;

    const { bitcoinjs } = syscoinUtils;
    const parent = bitcoinjs.Transaction.fromBuffer(quote.psbt.data.globalMap.unsignedTx.toBuffer());
    const { coinSelect, getAllocationsFromTx } = require("syscointx-js");
    // Only SYSX on inputs actually spent by the conversion is added to its
    // allocation. The remaining outpoints are still available to the burn.
    const remaining = new Map<string, { assetInfo?: { value: string } }>(inputs.map(coin => [
      `${String(coin.txId ?? coin.txid).toLowerCase()}:${Number(coin.vout)}`, coin,
    ]));
    let credited = value;
    for (const { hash, index } of parent.ins) {
      const key = `${Buffer.from(hash).reverse().toString("hex")}:${index}`;
      const coin = remaining.get(key);
      if (!coin) throw new Error("Unable to check the selected conversion input");
      if (coin.assetInfo) credited += BigInt(coin.assetInfo.value);
      remaining.delete(key);
    }
    const allocations = getAllocationsFromTx(parent);
    const allocation = allocations?.[0]?.values?.[0];
    const output = allocation && parent.outs[allocation.n];
    const script = bitcoinjs.address.toOutputScript(sysAddress, syscoinInstance.network);
    const data = parent.outs.find((out: { script: Uint8Array }) => out.script[0] === 0x6a);
    if (parent.version !== 139 || data?.value !== value ||
        !output || allocations.length !== 1 || allocations[0].values.length !== 1 ||
        String(allocations[0].assetGuid) !== SYSX_ASSET_GUID ||
        String(allocation.value) !== credited.toString() || !equalBytes(output.script, script)) {
      throw new Error("Unable to check the SYSX output for the next step");
    }

    const txid = parent.getId();
    const created = parent.outs.flatMap((out: { script: Uint8Array; value: bigint }, vout: number) =>
      equalBytes(out.script, script) ? [{
        txid, vout, address: sysAddress, value: out.value.toString(),
        ...(vout === allocation.n && { assetInfo: { assetGuid: SYSX_ASSET_GUID, value: credited.toString() } }),
      }] : []);
    const available = [...created, ...Array.from(remaining.values())];
    const target = { ethaddress: Buffer.from(destination.slice(2), "hex") };
    if (hd) {
      // Building a legacy PSBT fetches the unpublished v139 parent. Stop at
      // the same fee builder with the bridge burn's target-only asset policy.
      const options = { rbf: true, assetWhiteList: new Map() };
      const assets = assetMap(value);
      const coins = syscoinUtils.sanitizeBlockbookUTXOs(
        fundingAccount, available, syscoinInstance.network, options, assets, false
      );
      const burn = require("syscointx-js").assetAllocationBurn(
        target, options, coins, assets, sysAddress, feeRate, syscoinInstance.network
      );
      if (burn?.error === "INSUFFICIENT_FUNDS") throw new Error("INSUFFICIENT_FUNDS");
      if (!burn?.success || burn.txVersion !== 141) throw new Error("Unable to check the SYSX burn fee");
      return quote;
    }
    const project = (coins: object[]) => syscoinInstance.assetAllocationBurn(
      { ...target }, { ...burnOpts }, assetMap(value), sysAddress, feeRate, fundingAccount, coins
    );
    const burn = await project(available).catch(async (error: unknown) => {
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
    if (!destination || !inputs || hd) throw original;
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
