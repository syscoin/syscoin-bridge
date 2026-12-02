import * as secp256k1 from "@bitcoinerlab/secp256k1";
import { afterEach, beforeAll, describe, expect, it, jest } from "@jest/globals";
import { ECPairFactory } from "ecpair";
import { utils as syscoinUtils } from "syscoinjs-lib";
import SponsorWalletService from "../sponsor-wallet";
import SponsorUtxoReservation from "models/sponsor-utxo-reservation";
import { exportPsbtWithPrevouts } from "utils/psbt-prevouts";
import paymentFixture from "./fixtures/pali-p2mr-sponsored-burn.json";

const ECPair = ECPairFactory(secp256k1);
const network = syscoinUtils.syscoinNetworks.testnet;

const makePartiallySignedPsbt = () => {
  const user = ECPair.fromPrivateKey(Uint8Array.from(Buffer.alloc(32, 1)), {
    network,
  });
  const sponsor = ECPair.fromPrivateKey(Uint8Array.from(Buffer.alloc(32, 2)), {
    network,
  });
  const userScript = syscoinUtils.bitcoinjs.payments.p2wpkh({
    pubkey: user.publicKey,
    network,
  }).output!;
  const sponsorScript = syscoinUtils.bitcoinjs.payments.p2wpkh({
    pubkey: sponsor.publicKey,
    network,
  }).output!;
  const psbt = new syscoinUtils.bitcoinjs.Psbt({ network });
  psbt.addInput({
    hash: Buffer.alloc(32, 3),
    index: 0,
    witnessUtxo: { script: userScript, value: BigInt(10_000) },
  });
  psbt.addInput({
    hash: Buffer.alloc(32, 4),
    index: 1,
    witnessUtxo: { script: sponsorScript, value: BigInt(10_000) },
  });
  psbt.addOutput({ script: userScript, value: BigInt(18_000) });
  psbt.signInput(0, user);
  psbt.finalizeInput(0);
  return { psbt, sponsor };
};

describe("mixed-owner sponsored PSBT signing", () => {
  afterEach(() => { jest.restoreAllMocks(); });
  beforeAll(() => {
    process.env.IS_TESTNET = "true";
    syscoinUtils.bitcoinjs.initEccLib(secp256k1);
  });

  it("preserves Pali's finalized user input and signs the sponsor input", async () => {
    const { psbt, sponsor } = makePartiallySignedPsbt();
    const service = new SponsorWalletService() as any;
    const signed = await service.signPreparedUtxo(psbt, sponsor.toWIF());
    const transaction = syscoinUtils.bitcoinjs.Transaction.fromHex(
      signed.rawTransaction
    );

    expect(transaction.ins[0].witness).toHaveLength(2);
    expect(transaction.ins[1].witness).toHaveLength(2);
    expect(transaction.getId()).toBe(signed.txid);
  });

  it("rejects a tampered finalized user witness", async () => {
    const { psbt, sponsor } = makePartiallySignedPsbt();
    const witness = Buffer.from(psbt.data.inputs[0].finalScriptWitness!);
    witness[witness.length - 1] ^= 1;
    psbt.data.inputs[0].finalScriptWitness = witness;

    const service = new SponsorWalletService() as any;
    await expect(
      service.signPreparedUtxo(psbt, sponsor.toWIF())
    ).rejects.toThrow("invalid signature");
  });

  it("checks the user's signatures before signing the funding input", () => {
    const { psbt } = makePartiallySignedPsbt();
    const sponsorKey = `${"04".repeat(32)}:1`;
    const service = new SponsorWalletService() as any;
    expect(() => service.validatePreparedUserSignatures(psbt, sponsorKey)).not.toThrow();

    const witness = Buffer.from(psbt.data.inputs[0].finalScriptWitness!);
    witness[witness.length - 1] ^= 1;
    psbt.data.inputs[0].finalScriptWitness = witness;
    expect(() => service.validatePreparedUserSignatures(psbt, sponsorKey)).toThrow("invalid user signature");
  });

  // Pali's payment keyring signed this testnet burn with a disposable key. The
  // fixture contains only the public address, full parents and finalized user witness.
  const paliBurn = () => syscoinUtils.importPsbtFromJson({ psbt: paymentFixture.psbt, assets: "[]" }, network).psbt;
  const sponsor = ECPair.fromPrivateKey(Uint8Array.from(Buffer.alloc(32, 2)), { network });
  const sponsorAddress = syscoinUtils.bitcoinjs.payments.p2wpkh({ pubkey: sponsor.publicKey, network }).address;
  const inputKey = (input: { hash: Uint8Array; index: number }) =>
    `${Buffer.from(input.hash).reverse().toString("hex")}:${input.index}`;

  it("prepares an address-funded burn and co-signs Pali's real payment witness", async () => {
    const wallet = paliBurn();
    const parents = wallet.data.inputs.map((input: { nonWitnessUtxo: Uint8Array }) =>
      syscoinUtils.bitcoinjs.Transaction.fromBuffer(input.nonWitnessUtxo));
    const utxos = parents.map((tx: any) => ({
      txid: tx.getId(), vout: 0, value: tx.outs[0].value.toString(), confirmations: 6,
    }));
    const userIndex = wallet.data.inputs.findIndex((input: any) => input.finalScriptWitness);
    const funding = utxos[1 - userIndex];
    const assetInfo = { assetGuid: "123456", value: "10000000" };
    const user = { ...utxos[userIndex], assetInfo };
    const transfer = { type: "sys-to-nevm", amount: "0.1", utxoXpub: paymentFixture.address,
      utxoAddress: paymentFixture.address, nevmAddress: "0x" + "11".repeat(20) };
    const service = new SponsorWalletService() as any;
    const fetchMock = jest.spyOn(global, "fetch").mockImplementation(async (url) => {
      if (String(url).endsWith(`/api/v2/utxo/${paymentFixture.address}?confirmed=true`)) {
        // The address endpoint can omit address and path.
        return Response.json([{ ...user, address: sponsorAddress, assetInfo: { ...assetInfo, value: "20000000" } }, user]);
      }
      if (String(url).endsWith(`/api/v2/utxo/${sponsorAddress}`)) {
        return Response.json([funding, { ...funding, txid: "bb".repeat(32), value: "10000" }]);
      }
      throw new Error("Unexpected Blockbook endpoint");
    });
    const available = jest.spyOn(SponsorUtxoReservation, "find").mockReturnValue({ select: async () => [] } as any);
    const selected = await service.getEligibleBurnInputs(transfer);
    expect(selected).toEqual([{ ...user, address: paymentFixture.address }]);
    const sponsorUtxo = await service.selectPreparedSponsorUtxo(sponsorAddress, "funded-transfer", selected);
    const sponsorKey = inputKey(wallet.txInputs[1 - userIndex]);
    expect(sponsorUtxo).toEqual(funding);
    expect(available).toHaveBeenCalledWith(expect.objectContaining({ key: { $in: [sponsorKey] } }));
    const built = await service.buildSponsoredBurn(transfer, sponsorAddress, sponsorUtxo, selected);
    const prepared = await exportPsbtWithPrevouts(built.psbt, built.assets, async (id) =>
      parents.find((tx: any) => tx.getId() === id)?.toHex());
    const canonical = syscoinUtils.importPsbtFromJson(prepared, network).psbt;
    service.mergeUserSignatures(canonical, wallet, sponsorKey);
    service.validatePreparedUserSignatures(canonical, sponsorKey);
    const signed = await service.signPreparedUtxo(canonical, sponsor.toWIF());
    const tx = syscoinUtils.bitcoinjs.Transaction.fromHex(signed.rawTransaction);
    expect(tx.ins[userIndex].witness.map((item: Uint8Array) => item.length)).toEqual([7856, 32, 68, 33]);
    expect(tx.ins[1 - userIndex].witness).toHaveLength(2);
    expect(tx.virtualSize()).toBe(2232);
    expect(canonical.getFee()).toBe(BigInt(22390));
    expect(signed.txid).toBe(tx.getId());
    await expect(service.getEligibleBurnInputs({ ...transfer, utxoAddress: sponsorAddress })).rejects.toThrow("transfer address");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each(["signature", "public key", "leaf", "control", "sponsor prevout"] as const)(
    "rejects a payment with a changed %s before claiming sponsor funds", (changed) => {
      const psbt = paliBurn();
      const user = psbt.data.inputs.findIndex((input: any) => input.finalScriptWitness);
      const sponsorIndex = 1 - user;
      if (changed === "sponsor prevout") {
        psbt.data.inputs[sponsorIndex].witnessUtxo.value += BigInt(1);
      } else {
        const witness = psbt.data.inputs[user].finalScriptWitness;
        const offsets = { signature: 4, "public key": 7861, leaf: 7894, control: witness.length - 1 };
        witness[offsets[changed]] ^= 1;
      }
      const service = new SponsorWalletService() as any;
      expect(() => service.validatePreparedUserSignatures(psbt, inputKey(psbt.txInputs[sponsorIndex])))
        .toThrow("invalid user signature");
    }
  );
});
