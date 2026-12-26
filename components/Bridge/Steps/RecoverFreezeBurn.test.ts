import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { readFileSync } from "fs";
import { join } from "path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { TRANSFER_COLUMNS } from "components/Transfer/columns";
import ReceivedNevmPayout from "./ReceivedNevmPayout";
jest.mock("@contexts/useConstants", () => ({
  useConstants: () => ({ constants: { explorer: { nevm: "https://explorer.example" } } }),
}));
let hash: string | null = null, mutation: any, options: any;
const recover = jest.fn<any>(), mutate = jest.fn<any>(), cache = jest.fn<any>();
const compiled = ts.transpileModule(readFileSync(join(__dirname, "RecoverFreezeBurn.tsx"), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
}).outputText;
const componentExports: any = {};
new Function("require", "exports", compiled)((name: string) => {
  if (name === "react") return { ...React, useState: () => [hash, jest.fn()] };
  if (name === "react-query") return {
    useQueryClient: () => ({ setQueryData: cache }),
    useMutation: (key: unknown, fn: any, opts: any) => {
      expect(key).toEqual(["recover-freeze-burn", "transfer-1"]);
      mutation = fn; options = opts; return { mutate, isLoading: false };
    },
  };
  if (name === "../recover-freeze-burn") return { recoverExistingFreezeBurn: recover };
  if (name === "@mui/material") return {
    Box: ({ children }: any) => React.createElement("section", null, children),
    Typography: ({ children }: any) => React.createElement("p", null, children),
    TextField: ({ label, fullWidth: _fullWidth, ...props }: any) => React.createElement("input", { "aria-label": label, ...props }),
    Button: ({ children, ...props }: any) => React.createElement("button", props, children),
    Alert: ({ children }: any) => React.createElement("div", null, children),
  };
  return require(name);
}, componentExports);
beforeEach(() => { jest.clearAllMocks(); hash = null; });
describe("user existing-hash recovery control", () => {
  it("shows an explicitly non-signing path and disables invalid hashes", () => {
    const element = componentExports.default({ transferId: "transfer-1" });
    expect(renderToStaticMarkup(element)).toContain("does not sign or send another transaction");
    expect(element.props.children[2].props.disabled).toBe(true);
    expect(recover).not.toHaveBeenCalled();
  });
  it("offers a private recorded hash without automatically verifying or submitting it", async () => {
    const savedHash = `0x${"a".repeat(64)}`;
    const element = componentExports.default({ transferId: "transfer-1", savedHash });
    expect(renderToStaticMarkup(element)).toContain(savedHash);
    expect(mutate).not.toHaveBeenCalled();
    expect(recover).not.toHaveBeenCalled();
    element.props.children[2].props.onClick();
    await mutation();
    expect(recover).toHaveBeenCalledWith("transfer-1", savedHash);
  });
  it("submits only recovery and caches the returned transfer identity", async () => {
    hash = ` 0x${"a".repeat(64)} `;
    const element = componentExports.default({ transferId: "transfer-1" });
    expect(element.props.children[2].props.disabled).toBe(false);
    element.props.children[2].props.onClick(); expect(mutate).toHaveBeenCalledTimes(1);
    await mutation(); expect(recover).toHaveBeenCalledWith("transfer-1", hash!.trim());
    const result = { id: "transfer-1", status: "mint-sysx" }; options.onSuccess(result);
    expect(cache).toHaveBeenCalledWith(["transfer", "transfer-1"], result);
  });
});

describe("freeze controls while recovery is pending", () => {
  const freeze = jest.fn<any>();
  const refetchQueries = jest.fn();
  let depositsOpen = true;
  let count = 0, signError = false, freezeAttemptPending = false;
  let pendingHash: string | undefined;
  const code = ts.transpileModule(readFileSync(join(__dirname, "FreezeAndBurnSys.tsx"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText;
  const freezeExports: any = {};
  new Function("require", "exports", code + "\nexports.TestFreeze = FreezeAndBurn;")((name: string) => {
    if (name === "react-query") return { useIsMutating: () => count, useQueryClient: () => ({ isMutating: () => count, refetchQueries }) };
    if (name === "@contexts/ConnectedWallet/NEVMProvider") return { useNEVM: () => ({ expectedChainId: "0x39" }) };
    if (name === "../context/TransferContext") return { useTransfer: () => ({ transfer: { id: "transfer-1", logs: [], freezeAttemptPending }, saveTransfer: jest.fn() }) };
    if (name === "../hooks/useReturnDepositsOpen") return { useReturnDepositsOpen: () => depositsOpen };
    if (name === "../hooks/useFreezeAndBurn") return { useFreezeAndBurn: () => ({ mutate: freeze, isError: signError, pendingHash, isLoading: false, error: "RPC disconnected" }) };
    if (name === "../pending-freeze-burn") return require("../pending-freeze-burn");
    if (name === "../NEVMStepWrapepr" || name === "./RecoverFreezeBurn") return { __esModule: true, default: () => null };
    return require(name);
  }, freezeExports);
  beforeEach(() => { depositsOpen = true; count = 0; signError = false; freezeAttemptPending = false; pendingHash = undefined; freeze.mockClear(); });
  it("explains return costs before a new deposit and skips the reminder on resume", () => {
    const render = () => renderToStaticMarkup(freezeExports.TestFreeze({ successStatus: "confirm-freeze-burn-sys" }));
    expect(render()).toContain("mint SYSX and convert it to SYS");
    signError = true;
    expect(render()).toContain("mint SYSX and convert it to SYS");
    signError = false;
    pendingHash = "0x" + "12".repeat(32);
    expect(render()).not.toContain("mint SYSX and convert it to SYS");
  });
  it.each([false, true])("only offers transaction recovery while deposits are closed (saved hash=%s)", saved => {
    depositsOpen = false;
    if (saved) pendingHash = "0x" + "12".repeat(32);
    const element = freezeExports.TestFreeze({ successStatus: "confirm-freeze-burn-sys" });
    expect(element.props.children[1].props).toMatchObject({ transferId: "transfer-1", savedHash: pendingHash });
    expect(renderToStaticMarkup(element)).not.toMatch(/>Confirm<|>Retry<|Resume submitted burn/);
    expect(freeze).not.toHaveBeenCalled();
  });
  const signingButton = (element: React.ReactElement<any>) => {
    const children = React.Children.toArray(element.props.children) as React.ReactElement<any>[];
    const retry = children.find(child => child.props.action);
    const wrapper = retry?.props.action ?? children.find(child => child.props.children?.props?.onClick);
    return wrapper.props.children;
  };
  it.each([false, true])("disables %s error-state signing and rechecks pending state before any signature", (error) => {
    signError = error; count = 1;
    const element = freezeExports.TestFreeze({ successStatus: "confirm-freeze-burn-sys" });
    const button = signingButton(element);
    expect(button.props.disabled).toBe(true); button.props.onClick();
    expect(freeze).not.toHaveBeenCalled();
    count = 0;
    const earlier = freezeExports.TestFreeze({ successStatus: "confirm-freeze-burn-sys" });
    const earlierButton = signingButton(earlier);
    count = 1; earlierButton.props.onClick();
    expect(freeze).not.toHaveBeenCalled();
  });
  it.each([false, true])("offers only recovery for a server-recorded attempt (sign error=%s)", error => {
    freezeAttemptPending = true; signError = error;
    const element = freezeExports.TestFreeze({ successStatus: "confirm-freeze-burn-sys" });
    const html = renderToStaticMarkup(element);
    expect(html).toContain("Do not confirm another freeze");
    expect(html).toContain("NEVM chain ID");
    expect(html).toContain("Check saved status");
    expect(html).not.toContain(">Confirm<");
    expect(html).not.toContain(">Retry<");
    expect(element.props.children[3].props.transferId).toBe("transfer-1");
    element.props.children[2].props.onClick();
    expect(refetchQueries).toHaveBeenCalledWith(["transfer", "transfer-1"], { exact: true });
    expect(freeze).not.toHaveBeenCalled();
    pendingHash = "0x" + "12".repeat(32); signError = false;
    expect(renderToStaticMarkup(freezeExports.TestFreeze({ successStatus: "confirm-freeze-burn-sys" })))
      .toContain("Resume submitted burn");
  });
  it("retries signing without saving wallet errors as transfer progress", () => {
    signError = true;
    const element = freezeExports.TestFreeze({ successStatus: "confirm-freeze-burn-sys" });
    signingButton(element).props.onClick();
    expect(freeze).toHaveBeenCalledWith(undefined, { onSuccess: expect.any(Function), onError: expect.any(Function) });
  });
});

describe("persisted error recovery routing", () => {
  const recover = () => null;
  const steps = new Map<string, () => null>();
  let transfer: any;
  let watchingPayout: boolean;
  beforeEach(() => { watchingPayout = false; });
  const code = ts.transpileModule(readFileSync(join(__dirname, "../StepSwitch.tsx"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText;
  const switchExports: any = {};
  new Function("require", "exports", code)((name: string) => {
    if (name === "./context/TransferContext") return { useTransfer: () => ({ transfer, watchingPayout }) };
    if (name === "./Steps/RecoverFreezeBurn") return { __esModule: true, default: recover };
    if (name === "./Steps/ReceivedNevmPayout") return { __esModule: true, default: ReceivedNevmPayout };
    if (name.startsWith("./Steps/")) {
      if (!steps.has(name)) steps.set(name, () => null);
      return { __esModule: true, default: steps.get(name) };
    }
    return require(name);
  }, switchExports);
  it.each([false, true])("explains why an unfinished transfer is read-only (previous deployment=%s)", previousDeployment => {
    transfer = { id: "transfer-1", type: "nevm-to-sys", status: "mint-sysx", viewOnly: true, previousDeployment, logs: [] };
    const html = renderToStaticMarkup(switchExports.default({}));
    expect(html).toContain(previousDeployment ? "earlier bridge deployment" : "browser profile");
    expect(html).not.toContain(previousDeployment ? "browser profile" : "earlier bridge deployment");
  });

  it.each([false, true])("shows an included payout and its explorer link without wallet or save controls (viewOnly=%s)", (viewOnly) => {
    transfer = { id: "transfer-1", type: "sys-to-nevm", status: "finalizing",
      payoutTransactionHash: `0x${"a".repeat(64)}`, viewOnly, logs: [] };
    const received = switchExports.default({});
    expect(received.type).toBe(ReceivedNevmPayout);
    const html = renderToStaticMarkup(received);
    expect(html).toContain(">Received<");
    expect(html).toContain(`href="https://explorer.example/tx/${transfer.payoutTransactionHash}"`);
    expect(html).not.toContain("View only");
    expect(html).not.toContain("<button");
    transfer = { ...transfer, status: "completed" };
    expect(switchExports.default({}).type).toBe(steps.get("./Steps/CompleteSysToNevm"));
  });

  it("links Received in history only while a payout is observed", () => {
    const row = { type: "sys-to-nevm", status: "finalizing", payoutTransactionHash: `0x${"a".repeat(64)}` };
    const renderStatus = TRANSFER_COLUMNS.find((column) => column.field === "status")!.renderCell!;
    const html = (current: typeof row | Omit<typeof row, "payoutTransactionHash">) =>
      renderToStaticMarkup(renderStatus({ row: current, value: current.status } as any) as React.ReactElement);
    expect(html(row)).toContain(`href="https://explorer.example/tx/${row.payoutTransactionHash}"`);
    expect(html(row)).toContain(">Received<");
    expect(html({ type: "sys-to-nevm", status: "submit-proofs" })).not.toContain("href=");
    expect(html({ type: "sys-to-nevm", status: "finalizing" })).not.toContain(">Received<");
  });

  it("waits without signing and returns to confirmation when the return locks", () => {
    transfer = { id: "transfer-1", type: "nevm-to-sys", status: "finalizing",
      utxoFinalityPending: true, viewOnly: true, logs: [] };
    const waiting = renderToStaticMarkup(switchExports.default({}));
    expect(waiting).toContain("Checking Syscoin finality");
    expect(waiting).not.toContain("<button");
    transfer = { ...transfer, status: "confirm-burn-sysx", utxoFinalityPending: false, viewOnly: false };
    const confirmation = switchExports.default({});
    expect(confirmation.type).toBe(steps.get("./Steps/ConfirmUTXOTransaction"));
    expect(confirmation.props.successStatus).toBe("completed");
  });

  it("preserves the wallet's confirmation screen for an ordinary proof submission", () => {
    transfer = { id: "transfer-1", type: "sys-to-nevm", status: "finalizing", logs: [] };
    expect(switchExports.default({}).type).toBe(steps.get("./Steps/ConfirmNEVMTransaction"));
  });

  it("keeps read-only orphans passive and retains the submitted proof's explicit wallet action for its owner", () => {
    watchingPayout = true;
    transfer = { id: "transfer-1", type: "sys-to-nevm", status: "submit-proofs", viewOnly: true, logs: [] };
    const html = renderToStaticMarkup(switchExports.default({}));
    expect(html).toContain("Checking NEVM for the payout");
    expect(html).not.toContain("<button");
    transfer = { ...transfer, viewOnly: false };
    expect(switchExports.default({}).type).toBe(steps.get("./Steps/SubmitProofs"));
    transfer = { ...transfer, status: "finalizing" };
    expect(renderToStaticMarkup(switchExports.default({}))).toContain("Checking NEVM for the payout");
  });

  it("keeps a previously observed orphan off screen even when the owner has a saved proof hash", () => {
    watchingPayout = true;
    transfer = { id: "transfer-1", type: "sys-to-nevm", status: "finalizing", logs: [
      { status: "submit-proofs", payload: { data: { hash: `0x${"b".repeat(64)}` } } },
    ] };
    expect(renderToStaticMarkup(switchExports.default({}))).toContain("Checking NEVM for the payout");
    transfer.viewOnly = true;
    expect(renderToStaticMarkup(switchExports.default({}))).toContain("Checking NEVM for the payout");
  });

  it("offers only recovery, not new signing, for a persisted NEVM error", () => {
    transfer = { type: "nevm-to-sys", status: "error", id: "transfer-1", logs: [], freezeRecoveryAllowed: true };
    const element = switchExports.default({});
    expect(element.type).toBe(recover); expect(element.props.transferId).toBe("transfer-1");
    transfer = { ...transfer, type: "sys-to-nevm" };
    const html = renderToStaticMarkup(switchExports.default({}));
    expect(html).toContain("Contact support with transfer ID transfer-1");
    expect(html).toContain("Do not repeat the burn");
    expect(html).not.toContain("<button");
  });
  it("keeps a freeze submission error recovery-only instead of re-signing", () => {
    transfer = { type: "nevm-to-sys", status: "error", id: "transfer-1", freezeRecoveryAllowed: true, logs: [
      { status: "freeze-burn-sys", payload: { data: { hash: `0x${"a".repeat(64)}` } } },
    ] };
    expect(switchExports.default({}).type).toBe(recover);
  });
  it.each([undefined, false])("renders a neutral stopped state without recovery or signing for unavailable server permission (%s)", (allowed) => {
    transfer = { type: "nevm-to-sys", status: "error", id: "transfer-1", freezeRecoveryAllowed: allowed,
      logs: [{ status: "mint-sysx", payload: { data: { tx: "b".repeat(64) } } }] };
    const element = switchExports.default({});
    expect(element.type).not.toBe(recover);
    expect(Array.from(steps.values())).not.toContain(element.type);
    const html = renderToStaticMarkup(element);
    expect(html).toContain("cannot continue automatically");
    expect(html).not.toContain("<button"); expect(html).not.toContain("<input");
  });
  it.each([
    ["mint-sysx", "./Steps/MintSysx", undefined],
    ["confirm-mint-sysx", "./Steps/ConfirmUTXOTransaction", "mint-sysx"],
    ["burn-sysx", "./Steps/BurnSysx", undefined],
    ["confirm-burn-sysx", "./Steps/ConfirmUTXOTransaction", "burn-sysx"],
    ["finalizing", "./Steps/ConfirmUTXOTransaction", "burn-sysx"],
  ])("continues the server-projected %s checkpoint", (status, component, sourceStatus) => {
    transfer = { type: "nevm-to-sys", status, id: "transfer-1", logs: [] };
    const element = switchExports.default({});
    expect(element.type).toBe(steps.get(component as string));
    expect(element.props.sourceStatus).toBe(sourceStatus);
    expect(element.type).not.toBe(recover);
  });
});
