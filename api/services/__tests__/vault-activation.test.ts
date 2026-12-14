import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { checkReturnDepositFormat } from "../vault-activation";

const mockCall = jest.fn<any>();
const mockTip = jest.fn<any>();
const mockChain = jest.fn<any>();
const manager = "0x2222222222222222222222222222222222222222";
jest.mock("@constants", () => ({ ERC20_MANAGER_CONTRACT_ADDRESS: "0x2222222222222222222222222222222222222222" }));
jest.mock("utils/get-web3", () => ({ __esModule: true, default: { eth: {
  get call() { return mockCall; }, get getBlockNumber() { return mockTip; }, get getChainId() { return mockChain; },
  abi: new (jest.requireActual<any>("web3"))().eth.abi,
} } }));

const rules = { isTestnet: false, nextBlockHeight: 110, nevmStartHeight: 100, bridgeActivationHeight: 111,
  genesisHash: "0000022642db0346b6e01c2a397471f4f12e65d4f4251ec96c1f85367a61a7ab",
  preparationActive: true, bridgeRequiresP2MR: false, paymentProfile: "legacy-shake" as const };
const word = (n: number) => "0x" + n.toString(16).padStart(64, "0");

describe("coordinated NEVM return-deposit signing", () => {
  beforeEach(() => {
    mockTip.mockReset().mockResolvedValue(10);
    mockChain.mockReset().mockResolvedValue(57);
    mockCall.mockReset().mockResolvedValue(word(12));
  });
  it.each([57, 5700])("leaves a claim block before retiring legacy deposits on chain %i", async chainId => {
    const network = { ...rules, isTestnet: chainId === 5700 };
    mockChain.mockResolvedValue(chainId);
    mockTip.mockResolvedValueOnce(9);
    await expect(checkReturnDepositFormat({ ...network, nextBlockHeight: 109 }, false)).resolves.toEqual({ address: manager, chainId });
    expect(mockCall).toHaveBeenCalledWith({ to: manager, data: expect.stringMatching(/^0x[0-9a-f]{8}$/) }, 9);
    await expect(checkReturnDepositFormat(network, false)).rejects.toMatchObject({ statusCode: 422 });
    await expect(checkReturnDepositFormat(network, true)).rejects.toMatchObject({ statusCode: 422 });
  });
  it("switches to commitment deposits exactly at the mapped execution block", async () => {
    mockTip.mockResolvedValue(11);
    const active = { ...rules, nextBlockHeight: 111, bridgeRequiresP2MR: true };
    await expect(checkReturnDepositFormat(active, true)).resolves.toMatchObject({ address: manager });
    await expect(checkReturnDepositFormat(active, false)).rejects.toMatchObject({ statusCode: 422 });
  });
  it.each([0, 11, 13])("blocks legacy deposits when the vault cutoff %i differs from the mapped Core cutoff", async cutoff => {
    mockCall.mockResolvedValue(word(cutoff));
    await expect(checkReturnDepositFormat(rules, false)).rejects.toMatchObject({ statusCode: 503 });
  });
  it("preserves legacy deposits while both schedules are explicitly disabled", async () => {
    mockCall.mockResolvedValue(word(0));
    await expect(checkReturnDepositFormat({ ...rules, bridgeActivationHeight: 0 }, false)).resolves.toMatchObject({ chainId: 57 });
  });
  it("blocks unavailable vault state, wrong NEVM network, a stale tip or absent Core schedule", async () => {
    mockCall.mockResolvedValueOnce("0x");
    await expect(checkReturnDepositFormat(rules, false)).rejects.toMatchObject({ statusCode: 503 });
    mockChain.mockResolvedValueOnce(5700);
    await expect(checkReturnDepositFormat(rules, false)).rejects.toMatchObject({ statusCode: 503 });
    mockTip.mockResolvedValueOnce(9);
    await expect(checkReturnDepositFormat(rules, false)).rejects.toMatchObject({ statusCode: 503 });
    await expect(checkReturnDepositFormat({ ...rules, bridgeActivationHeight: undefined }, false)).rejects.toMatchObject({ statusCode: 503 });
  });
});
