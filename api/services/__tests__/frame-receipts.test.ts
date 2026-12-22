import { historicalFreezeEvent } from "@contexts/Transfer/abi/historical-freeze";
import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { encodeRlp, toBeHex, toQuantity, keccak256 } from "ethers";
import Web3 from "utils/web3";
import { COMMON_STATUS, ETH_TO_SYS_TRANSFER_STATUS, ITransfer, SYS_TO_ETH_TRANSFER_STATUS } from "@contexts/Transfer/types";
import managerAbi from "@contexts/Transfer/abi/SyscoinERC20Manager";
import relayAbi from "@contexts/Transfer/relay-abi";
import { syscoinTxIdFromWitnessStrippedHex } from "utils/syscoin-txid";

const mockEth = {
  abi: new Web3().eth.abi,
  getChainId: jest.fn<any>(), getBlock: jest.fn<any>(), getTransaction: jest.fn<any>(),
  getTransactionReceipt: jest.fn<any>(), getPastLogs: jest.fn<any>(),
};
// Account runtime and authorization profile get separate tests. The Core
// codec vectors intentionally use synthetic verification and proof frames.
const mockAccount = jest.fn<any>();
jest.mock("../frame-account", () => ({ assertPaliFrameAccount: mockAccount }));
const mockLive = jest.fn<any>();
const mockRaw = jest.fn<any>();
const mockProof = jest.fn<any>();
const mockCoreLocks = jest.fn<any>();
jest.mock("utils/core-chainlock", () => ({ getCoreChainLocks: mockCoreLocks }));
jest.mock("utils/get-web3", () => ({ __esModule: true, default: { eth: mockEth } }));
jest.mock("utils/live-utxo-transaction", () => ({ getLiveUtxoTransaction: mockLive }));
jest.mock("syscoinjs-lib", () => {
  const sdk = jest.requireActual<any>("syscoinjs-lib");
  return { ...sdk, utils: { ...sdk.utils, fetchBackendRawTx: mockRaw, fetchBackendSPVProof: mockProof } };
});
jest.mock("@constants", () => ({
  ERC20_MANAGER_CONTRACT_ADDRESS: "0x1111111111111111111111111111111111111111",
  RELAY_CONTRACT_ADDRESS: "0x5555555555555555555555555555555555555555",
}));
jest.mock("components/Bridge/context/Web", () => ({ useWeb3: () => ({ eth: mockEth }) }));
jest.mock("react-query", () => ({
  useQueryClient: () => ({ getQueryData: () => undefined }),
  useQuery: (key: unknown, opts: any) => opts.queryFn({ queryKey: key }).then(opts.select),
}));

import { utils } from "syscoinjs-lib";
import { version as sdkVersion } from "syscoinjs-lib/package.json";
import { frameAuthorizationTarget } from "utils/frame-transfer";
import { useNevmTransferConfirmation as readConfirmation } from "components/Bridge/hooks/useNevmTransaction";
import { getVerifiedFreezeBurnReceipt } from "../sponsor-utxo-eligibility";
import { assertFrameAuthorization, FrameAuthorizationPending } from "../frame-authorization";
import { findObservedProofPayouts, reconcileObservedPayouts } from "../observed-proof-payout";
import { assertTransferCompleted } from "../transfer-completion";
import { canonicalizeTransferProgress } from "../transfer-progress";
import TransferModel, { type Transfer } from "models/transfer";

const { formatters } = require("web3-core-helpers");
const abi = mockEth.abi;
const vault = "0x" + "11".repeat(20);
const sender = "0x" + "22".repeat(20);
const commitment = "33".repeat(32);
const relay = "0x" + "55".repeat(20);
const payer = "0x" + "77".repeat(20);
const genesisHash = "0x" + "aa".repeat(32);
const blockHash = "0x" + "bb".repeat(32);
const pins = { chainId: 57, genesisHash, vault, relay };
const identityData = "0x" + "cc".repeat(32);
const wei = "1000000000000000000", sats = "100000000";
const freeze = abi.encodeFunctionCall(managerAbi.find(entry => entry.name === "freezeBurnP2MR")!,
  [wei, "0x" + "00".repeat(20), "0", "0x" + commitment]);
const destination = utils.paymentAddressFromCommitment(commitment, utils.syscoinNetworks.mainnet);
const relayInput = (burn: string) => abi.encodeFunctionCall(relayAbi.find(entry => entry.name === "relayTx")!,
  ["100", "0x" + burn, "0", [], "0x1234", "0x4321", []] as any);
const base: ITransfer = {
  id: "frame-claim", type: "nevm-to-sys", version: "v2", createdAt: 1, amount: "1", agreedToTerms: true,
  utxoAddress: destination, utxoXpub: destination, paymentCommitment: commitment, nevmAddress: sender,
  status: ETH_TO_SYS_TRANSFER_STATUS.MINT_SYSX, logs: [],
};
const deposit = { sender, destination, amount: "1", paymentCommitment: commitment };
const uint = (n: bigint) => n ? toBeHex(n) : "0x";
const frame = (mode: number, flags: number, target: string | null, data: string, value = "0") => ({
  mode, flags, target, data, value: BigInt(value), execution: 100000, state: mode === 3 ? 0 : 10000,
});
const before = { ...process.env };
beforeEach(() => {
  Object.assign(process.env, { CHAIN_ID: "57", IS_TESTNET: "false",
    NEVM_RPC_URL: "https://offline.invalid", NEVM_FRAME_GENESIS_HASH: genesisHash,
    ERC20_MANAGER_CONTRACT_ADDRESS: vault, RELAY_CONTRACT_ADDRESS: relay });
  jest.resetAllMocks();
  mockCoreLocks.mockImplementation(async (ids: string[]) => new Map(ids.map((id) => [id, true])));
});
afterEach(() => { process.env = { ...before }; jest.restoreAllMocks(); });

// These match the Sysgeth/Core test vectors. Only the RPC and indexer reads
// are simulated. Web3 formats the flat log but leaves the nested log intact.
function fixture(options: {
  chain?: number; proofs?: boolean; to?: string; external?: boolean; failedTail?: boolean; atomic?: boolean;
  duplicate?: boolean; burn?: string; wrongFrame?: boolean; duplicateEvent?: boolean; mixedEvent?: boolean; value?: string;
} = {}) {
  const { to = vault, chain = 57, proofs = true } = options;
  const from = options.external ? "0x" + "88".repeat(20) : sender;
  const selected = frame(2, options.atomic ? 4 : 0, to,
    to === vault ? freeze : to === relay ? relayInput(options.burn ?? "01000000") : identityData,
    options.value ?? (to === vault ? wei : "0"));
  const frames = [
    ...(proofs ? [frame(3, 0, null, "0x" + "44".repeat(64) + "deadbeef"),
      frame(3, 0, null, "0x" + "55".repeat(64) + "ab".repeat(132))] : []),
    frame(1, 2, null, "0x1234"), frame(1, 1, payer, "0x5678"), frame(2, 0, null, "0x3456"),
    selected, ...(options.duplicate ? [selected] : []),
    ...(options.failedTail ? [frame(2, 0, null, "0xab")] : []),
  ];
  const raw = "0x06" + encodeRlp([
    toBeHex(chain), [], "0x07", from,
    frames.map(f => [uint(BigInt(f.mode)), uint(BigInt(f.flags)), f.target ?? "0x",
      [uint(BigInt(f.execution)), uint(BigInt(f.state))], uint(f.value), f.data]),
    [toBeHex(1000000), "0x01"], [],
  ]).slice(2);
  const { hash } = utils.decodeFrameTransaction(raw);
  const location = { blockHash, blockNumber: "0x64", transactionIndex: "0x1" };
  const tx = formatters.outputTransactionFormatter({
    hash, raw, ...location, from, sender: from, type: "0x6", frameProfile: "eip8141", to: null, input: "0x",
    value: toQuantity(frames.reduce((sum, f) => sum + f.value, BigInt(0))), gas: "0x123456",
    maxPriorityFeePerGas: "0x1", maxTotalFee: toQuantity(1000000), chainId: toQuantity(chain), nonce: "0x7",
    frames: frames.map(f => ({
      mode: toQuantity(f.mode), flags: toQuantity(f.flags), target: f.target, value: toQuantity(f.value), data: f.data,
      limits: { execution: toQuantity(f.execution), state: toQuantity(f.state) },
    })),
  });
  const event = managerAbi.find(entry => entry.name === (to === vault ? "TokenFreezeP2MR" : "TokenUnfreeze"))!;
  const paid = { ...location, transactionHash: hash, address: vault, logIndex: "0xa", removed: false,
    topics: [abi.encodeEventSignature(event), toBeHex(123456, 32), toBeHex(sender, 32)],
    data: toBeHex(BigInt(sats), 32) + (to === vault ? commitment : "") };
  const earlier = { ...paid, address: from, logIndex: "0x9", data: "0x1234", topics: [] };
  const historical = { ...paid, logIndex: "0xb", topics: [abi.encodeEventSignature(historicalFreezeEvent), ...paid.topics.slice(1)] };
  const events = to === frameAuthorizationTarget ? [] :
    options.mixedEvent ? [paid, historical] :
    options.duplicateEvent ? [paid, { ...paid, logIndex: "0xb" }] : [paid];
  const frameReceipts = frames.map((f, i) => ({
    status: options.failedTail && i === frames.length - 1 ? "0x0" : "0x1",
    gasUsed: { execution: toQuantity(f.mode === 3 ? f.execution : 20000), state: "0x0" },
    logs: f.data === "0x3456" ? [earlier, ...(options.wrongFrame ? events : [])] :
      i === frames.indexOf(selected) && !options.wrongFrame ? events : [],
  }));
  const receipt = formatters.outputTransactionReceiptFormatter({
    ...location, type: "0x6", transactionHash: hash, from, to: null, payer, frameReceipts,
    status: options.failedTail ? "0x0" : "0x1", gasUsed: "0x5cc60", cumulativeGasUsed: "0x5cc60",
    logs: structuredClone(frameReceipts.flatMap(f => f.logs)),
  });
  const block = { number: 100, hash: blockHash, transactions: [genesisHash, hash] };
  mockEth.getChainId.mockResolvedValue(chain);
  mockEth.getBlock.mockImplementation(async (n: unknown) => n === 0 ? { number: 0, hash: genesisHash } : block);
  mockEth.getTransaction.mockResolvedValue(tx);
  mockEth.getTransactionReceipt.mockResolvedValue(receipt);
  return { tx, receipt, hash, block };
}

describe("Frame SDK", () => {
  if (sdkVersion === "2.1.1") {
    it("rejects a paid identity call without the Frame SDK even when the RPC reports success", async () => {
      expect(utils.validateFrameReceipts).toBeUndefined();
      const hash = "0x" + "dc".repeat(32);
      mockEth.getChainId.mockResolvedValue(pins.chainId);
      mockEth.getBlock.mockResolvedValue({ number: 0, hash: genesisHash });
      mockEth.getTransaction.mockResolvedValue({
        hash, type: 6, frameProfile: "eip8141", to: null, input: "0x", raw: "0x06",
      });
      mockEth.getTransactionReceipt.mockResolvedValue({ transactionHash: hash, status: true });
      await expect(assertFrameAuthorization({ ...pins, hash, sender, data: identityData }))
        .rejects.toThrow("Frame-capable Syscoin SDK required");
      expect(mockAccount).not.toHaveBeenCalled();
    });
    return;
  }

  it.each([
    [57, true, "0x89a9f4af75398af18302326cf561c2647ee9fe63e90db5ae1ba5c3dffd607601"],
    [57, false, "0xc62c98bbeb374c0d365b204bddc49ab62324754b76e993c69acf7732f89c0a84"],
    [5700, true, "0x03b2a75e0911e81771aadb7226607dab9a59c8a2728c7396bc2e0c26991c83bd"],
    [5700, false, "0x09641dbc0078a8c4583fb1976ecff647f3b8ca730f67ccc72a0e1fa8c618d278"],
  ] satisfies [number, boolean, string][])("checks the chain %d Pali ID with proofs=%s", async (chain, proofs, id) => {
    process.env.CHAIN_ID = String(chain);
    process.env.IS_TESTNET = String(chain === 5700);
    const { hash, receipt } = fixture({ chain, proofs });
    const address = utils.paymentAddressFromCommitment(commitment,
      chain === 5700 ? utils.syscoinNetworks.testnet : utils.syscoinNetworks.mainnet);
    expect(hash).toBe(id);
    await expect(getVerifiedFreezeBurnReceipt({ ...base, utxoAddress: address, utxoXpub: address }, hash)).resolves.toBe(receipt);
  });

  it.each([false, true])("distinguishes an included failed deposit from an incomplete response (atomic=%s)", async atomic => {
    const { hash, receipt, block } = fixture({ atomic, failedTail: atomic });
    const selected = receipt.frameReceipts.at(atomic ? -2 : -1);
    selected.logs = [];
    receipt.logs.pop();
    if (!atomic) selected.status = "0x0";
    receipt.status = false;
    const poll = () => readConfirmation(hash, { frame: pins, deposit });
    await expect(poll()).resolves.toEqual({ confirmedReceipt: null, failedDepositHash: hash });
    await expect(getVerifiedFreezeBurnReceipt(base, hash)).rejects.toThrow("Bridge Frame call did not succeed");
    await expect(readConfirmation(hash, { frame: pins, deposit: { ...deposit, amount: "2" } }))
      .resolves.toEqual({ confirmedReceipt: null });
    const original = block.transactions[1];
    block.transactions[1] = genesisHash;
    await expect(poll()).resolves.toEqual({ confirmedReceipt: null });
    block.transactions[1] = original;
    mockEth.getTransactionReceipt.mockResolvedValueOnce(null);
    await expect(poll()).resolves.toEqual({ confirmedReceipt: null });
    receipt.status = true;
    await expect(poll()).resolves.toEqual({ confirmedReceipt: null });
    receipt.status = false;
    receipt.logs.length = 0;
    await expect(poll()).resolves.toEqual({ confirmedReceipt: null });
  });

  it("saves the pending call, then the canonical deposit despite an independent later failure", async () => {
    const { hash, receipt, tx } = fixture({ failedTail: true });
    const pending = { ...base, status: ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_FREEZE_BURN_SYS,
      logs: [{ status: ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS, date: 1, payload: { message: "", data: { hash } } }] };
    mockEth.getTransaction.mockResolvedValueOnce({ ...tx, blockNumber: null, blockHash: null, transactionIndex: null });
    await expect(canonicalizeTransferProgress(pending)).resolves.toMatchObject(pending);
    expect(mockEth.getTransactionReceipt).not.toHaveBeenCalled();
    const confirmed = { ...base, logs: [...pending.logs, { status: ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_FREEZE_BURN_SYS,
      date: 2, payload: { message: "", data: { transactionHash: hash, status: true } } }] };
    const result = await canonicalizeTransferProgress(confirmed, pending);
    expect(result.logs[1].payload.data).toBe(receipt);
    expect(receipt.status).toBe(false);
    await expect(readConfirmation(hash, { frame: pins, deposit })).resolves.toEqual({ confirmedReceipt: receipt });
  });

  it.each([
    ["a failed atomic group retaining contradictory logs", { atomic: true, failedTail: true }],
    ["a duplicate vault target", { duplicate: true }],
    ["an event retained in the wrong frame", { wrongFrame: true }],
    ["two payments", { duplicateEvent: true }],
    ["a Frame payment alongside a historical TokenFreeze", { mixedEvent: true }],
    ["a different native value", { value: "50" }],
  ] satisfies [string, Parameters<typeof fixture>[0]][])("rejects %s", async (_, options) => {
    const { hash } = fixture(options);
    await expect(getVerifiedFreezeBurnReceipt(base, hash)).rejects.toThrow();
    await expect(readConfirmation(hash, { frame: pins, deposit })).resolves.toEqual({ confirmedReceipt: null });
  });

  it.each([
    ["legacy deposit", ({ tx }) => { tx.type = 2; tx.to = vault; tx.input = freeze; }],
    ["wrong sender", ({ tx }) => { tx.sender = payer; }],
    ["wrong wire", ({ tx }) => { tx.raw = tx.raw.slice(0, -2) + "ab"; }],
    ["typed envelope hash", ({ tx }) => { tx.hash = keccak256(tx.raw); }],
    ["wrong frame projection", ({ tx }) => { tx.frames.at(-1).target = relay; }],
    ["wrong receipt type", ({ receipt }) => { receipt.type = "0x2"; }],
    ["unapproved payer", ({ receipt }) => { receipt.payer = sender; }],
    ["payer as sender", ({ receipt }) => { receipt.from = payer; }],
    ["wrong transaction index", ({ receipt }) => { receipt.transactionIndex = 0; }],
    ["different branch", ({ receipt }) => { receipt.blockHash = genesisHash; }],
    ["missing global log", ({ receipt }) => { receipt.logs.pop(); }],
    ["wrong log position", ({ receipt }) => { receipt.frameReceipts.at(-1).logs[0].logIndex = "0x7"; }],
    ["reorged payment", ({ receipt }) => { receipt.logs[1].removed = true; }],
    ["failed payment", ({ receipt }) => { receipt.frameReceipts.at(-1).status = "0x0"; }],
    ["missing proof outcome", ({ receipt }) => { receipt.frameReceipts.shift(); }],
    ["wrong event", ({ receipt }) => { receipt.logs[1].data = receipt.frameReceipts.at(-1).logs[0].data = "0x"; }],
    ["wrong chain", () => { mockEth.getChainId.mockResolvedValue(5700); }],
    ["wrong genesis", () => { mockEth.getBlock.mockResolvedValueOnce({ number: 0, hash: blockHash }); }],
    ["wrong block slot", ({ block }) => { block.transactions.reverse(); }],
  ] satisfies [string, (data: ReturnType<typeof fixture>) => void][])("rejects a %s", async (_, change) => {
    const input = fixture();
    change(input);
    await expect(getVerifiedFreezeBurnReceipt(base, input.hash)).rejects.toThrow();
  });

  it("requires canonical, matching challenge bytes and retries only while authorization is pending", async () => {
    const { hash } = fixture({ to: frameAuthorizationTarget });
    const request = { ...pins, hash, sender, data: identityData };
    mockEth.getTransactionReceipt.mockResolvedValueOnce(null);
    await expect(assertFrameAuthorization(request)).rejects.toBeInstanceOf(FrameAuthorizationPending);
    await expect(assertFrameAuthorization(request)).resolves.toBeUndefined();
    await expect(assertFrameAuthorization({ ...request, data: genesisHash })).rejects.toThrow("challenge");
    await expect(assertFrameAuthorization({ ...request, sender: payer })).rejects.toThrow();
    const reverted = fixture({ to: frameAuthorizationTarget, atomic: true, failedTail: true });
    await expect(assertFrameAuthorization({ ...request, hash: reverted.hash })).rejects.toThrow("did not succeed");
  });

  // Synthetic, unsigned Core-format transactions let the bridge exercise the
  // serialized v140 Frame ID and payment output without using a signer.
  function syscoin(version: 138 | 140 | 141, source?: ReturnType<typeof fixture>) {
    const { bufferUtils } = require("syscointx-js");
    const bitcoin = utils.bitcoinjs;
    const assetInfo = { assetGuid: "123456", value: sats };
    const mint = version === 140;
    const payload = bufferUtils.serializeAssetAllocations([
      { assetGuid: assetInfo.assetGuid, values: [{ n: mint ? 0 : 1, value: new utils.BN(sats) }] },
    ]);
    const details = source ? bufferUtils.serializeMintSyscoin({
      ethtxid: Buffer.from(source.hash.slice(2), "hex"), blockhash: Buffer.from(blockHash.slice(2), "hex"),
      txpos: 1, txparentnodes: Buffer.from(source.tx.raw.slice(2), "hex"), txpath: Buffer.from([1]),
      receiptpos: 0, receiptparentnodes: Buffer.from([192]), txroot: Buffer.alloc(32, 4), receiptroot: Buffer.alloc(32, 5),
    }) : bufferUtils.serializeAllocationBurn({ ethaddress: Buffer.from(version === 141 ? sender.slice(2) : "", "hex") });
    const tx = new bitcoin.Transaction();
    tx.version = version;
    tx.addInput(Buffer.alloc(32, 1), 0);
    const value = version === 138 ? sats : "680";
    tx.addOutput(bitcoin.address.toOutputScript(destination, utils.syscoinNetworks.mainnet), BigInt(value));
    tx.addOutput(bitcoin.script.compile([106, Buffer.concat([payload, details])]), BigInt(0));
    return {
      txid: tx.getId(), hex: tx.toHex(), confirmations: 1,
      tokenType: mint ? "SPTAssetAllocationMint" : version === 141 ? "SPTAssetAllocationBurnToNEVM" : "SPTAssetAllocationBurnToSyscoin",
      vin: [{ n: 0, addresses: [destination], value: "680", ...(mint ? {} : { assetInfo }) }],
      vout: [
        { n: 0, addresses: [destination], value, ...(mint ? { assetInfo } : {}) },
        { n: 1, value: "0", ...(mint ? {} : { assetInfo }) },
      ],
    };
  }

  const log = (status: ITransfer["status"], data: object) => ({ status, date: 1, payload: { message: "", data } });

  it("links a surviving deposit to its exact v140 proof and v138 P2MR conversion", async () => {
    const deposit = fixture({ failedTail: true });
    const mint = syscoin(140, deposit);
    const burn = syscoin(138);
    const lookup = async (_url: string, hash: string) => hash === mint.txid ? mint : burn;
    mockRaw.mockImplementation(lookup);
    mockLive.mockImplementation(lookup);
    const transfer = { ...base, status: COMMON_STATUS.COMPLETED,
      logs: [
        log(ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS, { hash: deposit.hash }),
        log(ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_FREEZE_BURN_SYS, { transactionHash: deposit.hash }),
        log(ETH_TO_SYS_TRANSFER_STATUS.MINT_SYSX, { tx: mint.txid }),
        log(ETH_TO_SYS_TRANSFER_STATUS.BURN_SYSX, { tx: burn.txid }),
      ] };
    await expect(canonicalizeTransferProgress(transfer)).resolves.toMatchObject({ status: "completed" });
    await expect(assertTransferCompleted(transfer)).resolves.toBeUndefined();
    const wrong = syscoin(140, { ...deposit, hash: keccak256(deposit.tx.raw) });
    const other = { ...transfer, logs: transfer.logs.map(entry => entry.status === "mint-sysx" ?
      log(ETH_TO_SYS_TRANSFER_STATUS.MINT_SYSX, { tx: wrong.txid }) : entry) };
    mockRaw.mockResolvedValueOnce(wrong);
    mockLive.mockResolvedValueOnce(wrong);
    await expect(assertTransferCompleted(other)).rejects.toThrow("does not prove this deposit");
  });

  function outbound(options: Parameters<typeof fixture>[0] = {}) {
    const burn = syscoin(141);
    const proof = { transaction: burn.hex, blockhash: "11".repeat(32), nevm_blockhash: "22".repeat(32),
      header: "1234", coinbase: "4321", index: 0, siblings: [], chainlock: true };
    mockRaw.mockResolvedValue(burn);
    mockLive.mockResolvedValue(burn);
    mockProof.mockResolvedValue({ result: proof });
    const result = fixture({ to: relay, burn: burn.hex, ...options });
    const transfer: ITransfer = { ...base, type: "sys-to-nevm", useSysx: true, paymentCommitment: undefined,
      status: COMMON_STATUS.COMPLETED, logs: [
        log(SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX, { tx: burn.txid }),
        log(SYS_TO_ETH_TRANSFER_STATUS.GENERATE_PROOFS, proof),
        log(SYS_TO_ETH_TRANSFER_STATUS.SUBMIT_PROOFS, { hash: result.hash }),
        log(COMMON_STATUS.FINALIZING, { transactionHash: result.hash }),
      ] };
    const row = { ...transfer, status: "finalizing", historyEvidence: {
      nevmAddress: sender, sourceTransactionHash: burn.txid, utxoAddresses: [destination],
    } } as Transfer;
    const query = { frame: pins, finalizedPayout: { manager: vault, recipient: sender, amount: "1", relay, sourceBurn: burn.txid } };
    return { ...result, burn, transfer, row, query };
  }

  it("requires canonical finalized payment before confirming a matching v141 burn in the UI and API", async () => {
    const { query, hash, receipt, transfer, block } = outbound({ failedTail: true });
    expect(query.finalizedPayout.sourceBurn).toBe(syscoinTxIdFromWitnessStrippedHex(transfer.logs[1].payload.data.transaction));
    await expect(canonicalizeTransferProgress(transfer)).resolves.toMatchObject({ status: "completed" });
    const pending = async (n: unknown) => n === 0 ? { number: 0, hash: genesisHash } : n === "finalized" ? { ...block, number: 99 } : block;
    mockEth.getBlock.mockImplementation(pending);
    await expect(readConfirmation(hash, query)).resolves.toEqual({ confirmedReceipt: null, receivedPayoutHash: hash });
    await expect(assertTransferCompleted(transfer)).rejects.toMatchObject({ status: 503 });
    mockEth.getBlock.mockImplementation(async (n: unknown) => n === "finalized" ? block : pending(n));
    await expect(readConfirmation(hash, query)).resolves.toEqual({ confirmedReceipt: receipt, receivedPayoutHash: hash });
    await expect(assertTransferCompleted(transfer)).resolves.toBeUndefined();
    block.transactions.reverse();
    await expect(readConfirmation(hash, query)).resolves.toEqual({ confirmedReceipt: null });
    await expect(assertTransferCompleted(transfer)).rejects.toThrow();
  });

  it("allows an independently observed third-party payout but rejects it as the user's own relay", async () => {
    const { query, hash, row, transfer } = outbound({ external: true, failedTail: true });
    await expect(readConfirmation(hash, query)).resolves.toEqual({ confirmedReceipt: null });
    await expect(canonicalizeTransferProgress(transfer)).rejects.toThrow();
    await expect(assertTransferCompleted(transfer)).rejects.toThrow();
    await expect(assertTransferCompleted(transfer, hash)).resolves.toBeUndefined();
    const save = jest.spyOn(TransferModel, "updateOne").mockResolvedValue({ matchedCount: 1 } as any);
    const seen = await reconcileObservedPayouts([row], mockEth as any);
    expect(mockAccount).not.toHaveBeenCalled();
    expect(seen.get(row.id)).toMatchObject({ finalized: true, transactionHash: hash });
    expect(save).toHaveBeenCalledTimes(1);
    mockEth.getTransaction.mockResolvedValue(null);
    expect((await reconcileObservedPayouts([row], mockEth as any)).size).toBe(0);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["different burn", { burn: "01000000" }],
    ["legacy-compatible value on nonpayable relay", { value: "1" }],
    ["wrong payment frame", { wrongFrame: true }],
    ["duplicate relay", { duplicate: true }],
    ["duplicate payout", { duplicateEvent: true }],
  ] satisfies [string, Parameters<typeof fixture>[0]][])("rejects relay evidence with %s", async (_, options) => {
    const { query, hash, row, transfer } = outbound(options);
    await expect(readConfirmation(hash, query)).resolves.toEqual({ confirmedReceipt: null });
    await expect(assertTransferCompleted(transfer, hash)).rejects.toThrow();
    expect((await findObservedProofPayouts([row], mockEth as any)).size).toBe(0);
  });

  it("requires the Pali runtime for authorization, deposit and wallet-submitted relay", async () => {
    mockAccount.mockRejectedValue(new Error("Unknown account"));
    const authorization = fixture({ to: frameAuthorizationTarget });
    await expect(assertFrameAuthorization({ ...pins, hash: authorization.hash, sender, data: identityData }))
      .rejects.toThrow("Unknown account");
    const { hash } = fixture();
    await expect(getVerifiedFreezeBurnReceipt(base, hash)).rejects.toThrow("Unknown account");
    const { transfer } = outbound();
    await expect(canonicalizeTransferProgress(transfer)).rejects.toThrow();
    await expect(assertTransferCompleted(transfer)).rejects.toThrow();
    expect(mockAccount).toHaveBeenCalledTimes(4);
  });
});
