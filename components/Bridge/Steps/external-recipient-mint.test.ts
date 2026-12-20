import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { utils } from "syscoinjs-lib";
import { version as sdkVersion } from "syscoinjs-lib/package.json";
import bridgeStatus from "api/services/__tests__/fixtures/blockbook-bridge-status.json";
import Mint from "./MintSysx";
import { clearPendingNativeConversion, recordNativeConversion, returnConversionId } from "../pending-native-conversion";
import Confirm from "./ConfirmUTXOTransaction";
import Burn from "./BurnSysx";
import { TransferSigningIntentError, verifyTransferSigningIntent, returnPaymentStatus } from "../transfer-signing-intent";
import { requestSponsoredUtxo } from "../hooks/sponsored-utxo";
import { useMintSysx as mintMutationHook } from "../hooks/useMintSysx";
import { ETH_TO_SYS_TRANSFER_STATUS, ITransfer } from "@contexts/Transfer/types";

const mockCommitment = "12".repeat(32);
const mockAccount = utils.paymentAddressFromCommitment(mockCommitment, utils.syscoinNetworks.mainnet);
const mockOther = utils.paymentAddressFromCommitment("21".repeat(32), utils.syscoinNetworks.mainnet);
const mockSource = "0x" + "44".repeat(32);
const mockPins = { chainId: 57, genesisHash: mockSource, vault: "0x" + "11".repeat(20), relay: "0x" + "77".repeat(20) };
let mockFrame = false;
let mockFunding: "wallet" | "recovery" | undefined;
const mockTxid = "55".repeat(32);
const mockTransfer = { id: "external-mint", type: "nevm-to-sys", amount: "1", status: "mint-sysx",
  utxoAddress: mockAccount, utxoXpub: mockAccount, paymentCommitment: mockCommitment, nevmAddress: "0x" + "33".repeat(20),
  logs: [{ status: "confirm-freeze-burn-sys", payload: { data: { transactionHash: mockSource } } }] } as ITransfer;
let mockSelected: string | undefined, mockEnabled = true, mockError: unknown;
const mockMint = jest.fn<any>(), mockSend = jest.fn<any>();
const mockMutate = jest.fn<(submission: { funding: "wallet" | "sponsor" | "recovery"; transactionHash: string; txid?: string },
  callbacks: { onSuccess: (txid: string) => void }) => void>();
const mockSave = jest.fn<any>(), mockLookup = jest.fn<any>(), mockExport = jest.fn<any>();
jest.mock("../context/TransferContext", () => ({ useTransfer: () => ({ transfer: mockTransfer, saveTransfer: mockSave }) }));
jest.mock("@contexts/useConstants", () => ({ useConstants: () => ({ constants: {
  ...(mockFrame && { frameDepositsOnly: true, frameGenesisHash: mockPins.genesisHash, chain_id: "57",
    contracts: { relayContract: { address: mockPins.relay }, ecr20ManagerContract: { address: mockPins.vault } } }),
  isTestnet: false, rpc: { nevm: "https://example.test" }, explorer: { utxo: "https://example.test" } } }) }));
jest.mock("../context/Syscoin", () => ({ useSyscoin: () => ({ assetAllocationMint: mockMint, network: utils.syscoinNetworks.mainnet }) }));
jest.mock("@contexts/PaliWallet/usePaliWallet", () => ({
  usePaliWallet: () => ({ version: "v2", connectedAccount: mockSelected, xpubAddress: mockSelected }),
  usePaliWalletV2: () => ({ isBitcoinBased: true, isTestnet: false, sendTransaction: mockSend,
    connectedAccount: mockSelected, xpubAddress: mockSelected, paymentCommitment: mockCommitment, paymentSignatureSuite: "shrincs-sha256-v1" }),
}));
jest.mock("../hooks/useFeatureFlags", () => ({ useFeatureFlags: () => ({ isEnabled: () => mockEnabled }) }));
jest.mock("../transfer-signing-intent", () => ({ ...jest.requireActual<any>("../transfer-signing-intent"), verifyTransferSigningIntent: jest.fn() }));
jest.mock("../hooks/sponsored-utxo", () => ({ requestSponsoredUtxo: jest.fn() }));
jest.mock("utils/psbt-prevouts", () => ({ exportPsbtWithPrevouts: (...args: any[]) => mockExport(...args) }));
jest.mock("../hooks/useUtxoTransaction", () => ({ useUtxoTransaction: (...args: any[]) => mockLookup(...args) }));
jest.mock("react-query", () => ({ useMutation: (_key: unknown, fn: any) => ({
  execute: fn, mutate: mockMutate, isError: Boolean(mockError), error: mockError,
  variables: mockFunding && { funding: mockFunding },
}) }));

const props = { successStatus: ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_MINT_SYSX };
const renderMint = () => renderToStaticMarkup(React.createElement(Mint, props));
const run = (funding: "sponsor" | "wallet" | "recovery", txid?: string) => (mintMutationHook(mockTransfer) as unknown as {
  execute(input: { funding: string; transactionHash: string; txid?: string }): Promise<string>;
}).execute({ funding, transactionHash: mockSource, txid });

describe("external recipient SYSX mint", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearPendingNativeConversion(returnConversionId(mockTransfer.id, "mint-sysx"), mockTxid);
    mockSelected = undefined; mockError = undefined; mockEnabled = true;
    mockFrame = false;
    mockFunding = undefined;
    delete mockTransfer.paymentCommitment;
    jest.mocked(verifyTransferSigningIntent).mockResolvedValue({ ...mockTransfer, mintSourceHash: mockSource } as any);
  });

  it.each(["wallet", "sponsor"] as const)("cannot mint a P2MR return with a non-Frame intent (%s)", async funding => {
    mockTransfer.paymentCommitment = mockCommitment;
    jest.mocked(verifyTransferSigningIntent).mockResolvedValue({ ...mockTransfer, mintSourceHash: mockSource } as any);
    await expect(run(funding)).rejects.toThrow("verified Frame deposit");
    expect(mockMint).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
    expect(requestSponsoredUtxo).not.toHaveBeenCalled();
  });

  it.each(["absent", "different", "recipient"])("keeps a legacy transfer recovery-only with %s Pali", async selected => {
    mockSelected = selected === "absent" ? undefined : selected === "different" ? mockOther : mockAccount;
    const html = renderMint();
    expect(html).toContain("cannot create a mint for a legacy deposit");
    expect(html).toContain("Recover an already confirmed mint");
    expect(html).not.toContain("Confirm sponsored mint");
    expect(html).not.toContain("Mint with recipient wallet");
    for (const funding of ["wallet", "sponsor"] as const) {
      await expect(run(funding)).rejects.toThrow("cannot create a mint for a legacy deposit");
    }
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockMint).not.toHaveBeenCalled();
    expect(requestSponsoredUtxo).not.toHaveBeenCalled();
  });

  it("offers only the recipient wallet for Frame mints even with the sponsorship flag", async () => {
    authorizeFrame();
    expect(renderMint()).toContain("Connect Pali Wallet");
    mockSelected = mockOther;
    expect(renderMint()).toContain("Switch Account");
    expect(renderMint()).not.toContain("Mint with recipient wallet");
    mockSelected = mockAccount;
    expect(renderMint()).toContain("Mint with recipient wallet");
    expect(renderMint()).not.toContain("Confirm sponsored mint");
    await expect(run("sponsor")).rejects.toThrow("Pali wallet funding");
    expect(requestSponsoredUtxo).not.toHaveBeenCalled();
    expect(mockMint).not.toHaveBeenCalled();
  });

  it("points an underfunded Frame mint back to its recipient without repeating the deposit", () => {
    mockEnabled = false;
    mockFunding = "wallet";
    authorizeFrame();
    mockError = new Error("INSUFFICIENT_FUNDS");
    const html = renderMint();
    expect(html).toContain("Add native SYS to the receiving address " + mockAccount);
    expect(html).toContain("Do not deposit again");
    expect(html).not.toContain("INSUFFICIENT_FUNDS");
    mockFunding = "recovery";
    expect(renderMint()).not.toContain("Do not deposit again");
    mockFunding = "wallet";
    mockError = new Error("RPC unavailable");
    expect(renderMint()).toContain("RPC unavailable");
    expect(renderMint()).not.toContain("Add native SYS");
    mockError = new Error("INSUFFICIENT_FUNDS");
    delete mockTransfer.paymentCommitment;
    expect(renderMint()).not.toContain("Add native SYS to the receiving address");
  });

  function authorizeFrame() {
    mockTransfer.paymentCommitment = mockCommitment;
    mockFrame = true;
    const paymentStatus = { ...bridgeStatus.backend, chain: "main", p2mr: { ...bridgeStatus.backend.p2mr,
      bridgeRequiresP2MR: true, shrincsPaymentActive: true, nextBlockHeight: 101, paymentSignatureSuite: "shrincs-sha256-v1" } };
    jest.mocked(verifyTransferSigningIntent).mockResolvedValue({
      ...mockTransfer, mintSourceHash: mockSource, frame: mockPins, paymentStatus,
    } as any);
    return paymentStatus;
  }

  it("requires Frame proof support and the exact payment commitment for a wallet-funded return", async () => {
    mockSelected = mockAccount;
    const paymentStatus = authorizeFrame();
    if (sdkVersion === "2.1.1") {
      await expect(run("wallet")).rejects.toThrow("Frame deposits require");
      expect(mockMint).not.toHaveBeenCalled();
      expect(mockSend).not.toHaveBeenCalled();
      return;
    }
    mockMint.mockResolvedValue({ psbt: "proof-psbt", assets: [] });
    mockExport.mockResolvedValue({ psbt: "prepared-mint" });
    mockSend.mockResolvedValue({ tx: mockTxid });
    await expect(run("wallet")).resolves.toBe(mockTxid);
    expect(mockMint).toHaveBeenCalledWith(expect.objectContaining({ ethtxid: mockSource, frameDepositsOnly: true, expectedPayment:
      expect.objectContaining({ commitment: mockCommitment, destination: mockAccount, amount: "100000000", freezer: mockTransfer.nevmAddress }) }),
      { rbf: true, shrincsPayment: { status: paymentStatus, addresses: [mockAccount] } },
      undefined, mockAccount, expect.anything(), mockAccount);
    expect(mockSend).toHaveBeenCalledWith({ psbt: "prepared-mint" }, mockAccount);
  });

  it.each(["verified", "wrong account", "missing", "stale", "wrong chain", "wrong suite"])(
    "accepts a Frame mint witness only for the verified wallet (%s)", async scenario => {
      mockSelected = scenario === "wrong account" ? mockOther : mockAccount;
      const paymentStatus = scenario === "missing" ? undefined : {
        ...bridgeStatus.backend, chain: scenario === "wrong chain" ? "test" : "main",
        p2mr: { ...bridgeStatus.backend.p2mr, bridgeRequiresP2MR: true, shrincsPaymentActive: true,
          nextBlockHeight: scenario === "stale" ? 100 : 101,
          paymentSignatureSuite: scenario === "wrong suite" ? "unknown" : "shrincs-sha256-v1" },
      };
      const status = () => returnPaymentStatus({
        ...mockTransfer, paymentCommitment: mockCommitment, paymentStatus,
        frame: mockPins,
      } as any, {
        isBitcoinBased: true, isTestnet: false, connectedAccount: mockSelected, xpubAddress: mockSelected,
        paymentCommitment: mockCommitment, paymentSignatureSuite: "shrincs-sha256-v1",
      } as any, utils.syscoinNetworks.mainnet);
      if (scenario === "verified") expect(status()).toEqual(paymentStatus);
      else expect(status).toThrow(/matching P2MR payment account/);
    }
  );

  it("shares the Frame wallet reservation and acknowledged mint across retries even without onSuccess", async () => {
    authorizeFrame();
    mockSelected = mockAccount;
    mockMint.mockResolvedValue({ psbt: "proof-psbt", assets: [] });
    mockExport.mockResolvedValue({ psbt: "prepared-mint" });
    mockSend.mockResolvedValue({ tx: mockTxid });
    const first = run("wallet");
    await expect(run("wallet")).rejects.toThrow("already in progress");
    await expect(first).resolves.toBe(mockTxid);
    await expect(run("wallet")).resolves.toBe(mockTxid);
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(requestSponsoredUtxo).not.toHaveBeenCalled();
    jest.mocked(verifyTransferSigningIntent).mockResolvedValueOnce({ ...mockTransfer, mintSourceHash: "0x" + "ff".repeat(32) } as any);
    await expect(run("wallet")).rejects.toThrow("Mint source changed");
  });

  it("keeps a saved legacy mint ready to resume without opening the wallet", async () => {
    recordNativeConversion(returnConversionId(mockTransfer.id, "mint-sysx"), mockTxid);
    expect(renderMint()).toContain("Save it to continue");
    await expect(run("wallet")).resolves.toBe(mockTxid);
    expect(requestSponsoredUtxo).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockMint).not.toHaveBeenCalled();
  });

  it.each([ETH_TO_SYS_TRANSFER_STATUS.MINT_SYSX, ETH_TO_SYS_TRANSFER_STATUS.BURN_SYSX] as const)(
    "saves the received %s hash after a wallet change without another quote or signature", status => {
      const original = mockTransfer.status;
      const id = returnConversionId(mockTransfer.id, status);
      const receipt = recordNativeConversion(id, mockTxid);
      try {
        mockTransfer.status = status;
        mockSelected = mockOther;
        const mint = status === "mint-sysx";
        const successStatus = mint ? props.successStatus : ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_BURN_SYSX;
        const screen = (mint ? Mint({ successStatus }) : Burn({ successStatus })) as React.ReactElement<any>;
        const alert = mint ? React.Children.toArray(screen.props.children).find(child =>
          React.isValidElement<any>(child) && child.props.action) as React.ReactElement<any> : screen;
        alert.props.action.props.onClick();
        expect(mockSave).toHaveBeenCalledWith(expect.objectContaining({ status: successStatus,
          logs: expect.arrayContaining([expect.objectContaining({ status, date: receipt.date,
            payload: expect.objectContaining({ data: { tx: mockTxid } }) })]) }));
        expect(verifyTransferSigningIntent).not.toHaveBeenCalled();
        expect(mockSend).not.toHaveBeenCalled();
        expect(mockMutate).not.toHaveBeenCalled();
      } finally {
        mockTransfer.status = original;
        clearPendingNativeConversion(id, mockTxid);
      }
    }
  );

  it("stops wallet dispatch when the authorized Frame mint changes during proof construction", async () => {
    const paymentStatus = authorizeFrame();
    mockSelected = mockAccount;
    jest.mocked(verifyTransferSigningIntent).mockResolvedValueOnce({
      ...mockTransfer, mintSourceHash: mockSource, frame: mockPins, paymentStatus,
    } as any).mockRejectedValueOnce(new TransferSigningIntentError("Frame mint changed", 422));
    mockMint.mockResolvedValue({ psbt: "prepared", assets: [] });
    mockExport.mockResolvedValue({ psbt: "prepared-mint" });
    await expect(run("wallet")).rejects.toThrow("Frame mint changed");
    expect(mockMint).toHaveBeenCalledTimes(1);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("recovers a confirmed legacy mint after the cutoff with sponsorship disabled", async () => {
    const original = mockTransfer.paymentCommitment;
    delete mockTransfer.paymentCommitment;
    mockEnabled = false;
    try {
      expect(renderMint()).toContain("Recover an already confirmed mint");
      jest.mocked(verifyTransferSigningIntent).mockRejectedValueOnce(new TransferSigningIntentError("Legacy SYSX mints closed", 422));
      jest.mocked(requestSponsoredUtxo).mockResolvedValue({ sponsored: false, reason: "Mint already confirmed", txid: mockTxid });
      await expect(run("wallet")).resolves.toBe(mockTxid);
      expect(requestSponsoredUtxo).toHaveBeenCalledWith(mockTransfer.id, "recover-mint", undefined, undefined);
      expect(mockMint).not.toHaveBeenCalled();
      expect(mockSend).not.toHaveBeenCalled();
    } finally { mockTransfer.paymentCommitment = original; }
  });

  it("recovers a confirmed payment-commitment mint by wallet txid with sponsorship disabled", async () => {
    mockTransfer.paymentCommitment = mockCommitment;
    mockEnabled = false;
    expect(renderMint()).toContain("Recover an already confirmed mint");
    const screen = Mint(props) as React.ReactElement<any>;
    const details = React.Children.toArray(screen.props.children).find(child =>
      React.isValidElement(child) && child.type === "details") as React.ReactElement<any>;
    const form = React.Children.toArray(details.props.children).find(child =>
      React.isValidElement(child) && child.type === "form") as React.ReactElement<any>;
    const formData = new FormData();
    const txid = "ab".repeat(32);
    formData.set("mintTxid", txid.toUpperCase());
    const formReader = jest.spyOn(globalThis, "FormData").mockImplementation(() => formData);
    try {
      form.props.onSubmit({ preventDefault: jest.fn(), currentTarget: {} });
    } finally {
      formReader.mockRestore();
    }
    const [submission, callbacks] = mockMutate.mock.calls[0];
    expect(submission).toEqual({ funding: "recovery", transactionHash: mockSource, txid });
    jest.mocked(requestSponsoredUtxo).mockResolvedValueOnce({ sponsored: false, reason: "Mint already confirmed", txid });
    callbacks.onSuccess(await run(submission.funding, submission.txid));
    expect(mockSave).toHaveBeenCalledWith(expect.objectContaining({
      status: ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_MINT_SYSX,
      logs: expect.arrayContaining([expect.objectContaining({ payload: expect.objectContaining({ data: { tx: txid } }) })]),
    }));
    expect(requestSponsoredUtxo).toHaveBeenCalledWith(mockTransfer.id, "recover-mint", undefined, txid);
    jest.mocked(requestSponsoredUtxo).mockResolvedValueOnce({ sponsored: false, reason: "No confirmed mint was found for this transfer." });
    await expect(run("recovery", mockTxid)).rejects.toThrow("No confirmed mint was found");
    expect(verifyTransferSigningIntent).not.toHaveBeenCalled();
    expect(mockMint).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("keeps the self-funded path behind the wallet gate when sponsorship is disabled", () => {
    authorizeFrame();
    mockEnabled = false;
    expect(renderMint()).toContain("Connect Pali Wallet");
    expect(renderMint()).not.toContain("Confirm sponsored mint");
    mockSelected = mockAccount;
    expect(renderMint()).toContain("Mint with recipient wallet");
  });

  it("leaves legacy recovery retryable after a lookup error without offering a new mint", async () => {
    jest.mocked(requestSponsoredUtxo).mockRejectedValueOnce(new Error("RPC unavailable"));
    try { await run("recovery"); } catch (error) { mockError = error; }
    mockSelected = mockAccount;
    expect(renderMint()).toContain("Check confirmed mint");
    expect(renderMint()).toContain("RPC unavailable");
    expect(renderMint()).not.toContain("Mint with recipient wallet");
    expect(mockSend).not.toHaveBeenCalled();
  });


  it("reads confirmation without Pali and still gates the following SYSX spend", () => {
    mockTransfer.logs.push({ status: ETH_TO_SYS_TRANSFER_STATUS.MINT_SYSX, payload: { data: { tx: mockTxid } } } as any);
    try {
      mockLookup.mockReturnValue({ isFetched: false });
      const html = renderToStaticMarkup(React.createElement(Confirm, { ...props,
        sourceStatus: ETH_TO_SYS_TRANSFER_STATUS.MINT_SYSX, invalidStateMessage: "missing", loadingMessage: "Waiting for mint" }));
      expect(html).toContain("Waiting for mint");
      expect(mockLookup).toHaveBeenCalledWith(mockTxid, undefined);
      expect(renderToStaticMarkup(React.createElement(Burn, props))).toContain("Connect Pali Wallet");
    } finally { mockTransfer.logs.pop(); }
  });
});
