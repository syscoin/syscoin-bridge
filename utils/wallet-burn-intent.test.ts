import { expect, it } from "@jest/globals";
import { Buffer as BrowserBuffer } from "buffer/";
import { utils } from "syscoinjs-lib";
import walletBurn from "api/services/__tests__/fixtures/pali-p2mr-wallet-burn.json";
import payment from "api/services/__tests__/fixtures/pali-p2mr-sponsored-burn.json";
import { assertOutboundBurnPayload, assertWalletBurnIntent } from "./wallet-burn-intent";

const network = utils.syscoinNetworks.testnet;
const intent = { utxoAddress: payment.address, utxoXpub: payment.address, nevmAddress: "0x" + "11".repeat(20), amount: "0.1" };

it("binds a server-prepared wallet burn to the displayed transfer amount and recipient", () => {
  expect(() => assertWalletBurnIntent(walletBurn, intent, network)).not.toThrow();
  expect(() => assertWalletBurnIntent(walletBurn, { ...intent, amount: "0.2" }, network)).toThrow("amount or recipient");
  expect(() => assertWalletBurnIntent(walletBurn, { ...intent, nevmAddress: "0x" + "22".repeat(20) }, network)).toThrow("amount or recipient");
});

it.each(["mainnet", "testnet"] as const)("checks v141 and the exact recipient before signing on %s", name => {
  const { psbt } = utils.importPsbtFromJson(walletBurn, utils.syscoinNetworks[name]);
  expect(() => assertOutboundBurnPayload(psbt, { ...intent, nevmAddress: "0X" + "11".repeat(20) }))
    .not.toThrow();
  expect(() => assertOutboundBurnPayload(psbt, { ...intent, nevmAddress: "0X" + "22".repeat(20) }))
    .toThrow("amount or recipient");
  expect(() => assertOutboundBurnPayload(psbt, { ...intent, nevmAddress: "0X" + "11".repeat(19) }))
    .toThrow("Invalid NEVM address");
  expect(() => assertOutboundBurnPayload(psbt, { ...intent, nevmAddress: "0X" + "00".repeat(20) }))
    .toThrow("Invalid NEVM address");
  const altered = new utils.bitcoinjs.Psbt({ network: utils.syscoinNetworks[name] });
  altered.setVersion(138);
  psbt.txInputs.forEach((input: any, index: number) => altered.addInput({ ...input, ...psbt.data.inputs[index] }));
  psbt.txOutputs.forEach((output: any) => altered.addOutput(output));
  expect(() => assertOutboundBurnPayload(altered, intent)).toThrow("v141");
});

it("checks bitcoinjs Uint8Array scripts and hashes using the browser Buffer polyfill", () => {
  const original = global.Buffer;
  global.Buffer = BrowserBuffer as unknown as typeof Buffer;
  try {
    expect(() => assertWalletBurnIntent(walletBurn, intent, network)).not.toThrow();
    expect(() => assertWalletBurnIntent(walletBurn, { ...intent, amount: "0.2" }, network)).toThrow("amount or recipient");
  } finally {
    global.Buffer = original;
  }
});

it.each(["another change address", "excessive fee", "native value in the burn output"])(
  "withholds wallet dispatch for %s", change => {
    const { psbt } = utils.importPsbtFromJson(walletBurn, network);
    const edited = new utils.bitcoinjs.Psbt({ network });
    edited.setVersion(psbt.version);
    psbt.txInputs.forEach((input: any, index: number) => edited.addInput({ ...input, ...psbt.data.inputs[index] }));
    for (const output of psbt.txOutputs) {
      let { value, script } = output;
      if (script[0] === 0x6a && change === "native value in the burn output") value = BigInt(500);
      if (script[0] !== 0x6a && change === "excessive fee") value = BigInt(500);
      if (script[0] !== 0x6a && change === "another change address") script = Buffer.from("0014" + "22".repeat(20), "hex");
      edited.addOutput({ script, value });
    }
    expect(() => assertWalletBurnIntent({ ...walletBurn, psbt: edited.toBase64() }, intent, network))
      .toThrow(change === "excessive fee" ? "fee policy" : "outputs do not match");
  }
);
