import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { readFileSync } from "fs";
import { join } from "path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
let stateReads = 0;
let hash = "", index = "", mutation: any, options: any;
const recover = jest.fn<any>(), mutate = jest.fn<any>(), cache = jest.fn<any>();
const compiled = ts.transpileModule(readFileSync(join(__dirname, "RecoverFreezeBurn.tsx"), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
}).outputText;
const componentExports: any = {};
new Function("require", "exports", compiled)((name: string) => {
  if (name === "react") return { ...React, useState: () => [stateReads++ % 2 === 0 ? hash : index, jest.fn()] };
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
beforeEach(() => { jest.clearAllMocks(); hash = ""; index = ""; stateReads = 0; });
describe("user existing-hash recovery control", () => {
  it("shows an explicitly non-signing path and disables invalid hashes", () => {
    const element = componentExports.default({ transferId: "transfer-1", acceptsUserOperation: true });
    expect(renderToStaticMarkup(element)).toContain("Recover a confirmed freeze");
    expect(element.props.children[3].props.disabled).toBe(true);
    expect(recover).not.toHaveBeenCalled();
  });
  it("offers only a transaction hash for ordinary V2 deposits", async () => {
    hash = "0x" + "a".repeat(64); index = "7";
    const element = componentExports.default({ transferId: "transfer-1", acceptsUserOperation: false });
    const html = renderToStaticMarkup(element);
    expect(html).toContain("Freeze transaction hash");
    expect(html).not.toContain("UserOperation");
    expect(html).not.toContain("Receipt event index");
    await mutation();
    expect(recover).toHaveBeenCalledWith("transfer-1", hash, undefined);
  });
  it("submits only recovery and caches the returned transfer identity", async () => {
    hash = ` 0x${"a".repeat(64)} `;
    const element = componentExports.default({ transferId: "transfer-1", acceptsUserOperation: true });
    expect(element.props.children[3].props.disabled).toBe(false);
    element.props.children[3].props.onClick(); expect(mutate).toHaveBeenCalledTimes(1);
    await mutation(); expect(recover).toHaveBeenCalledWith("transfer-1", hash.trim(), undefined);
    const result = { id: "transfer-1", status: "mint-sysx" }; options.onSuccess(result);
    expect(cache).toHaveBeenCalledWith(["transfer", "transfer-1"], result);
  });
});

describe("freeze controls while recovery is pending", () => {
  const freeze = jest.fn<any>();
  let count = 0, signError = false, freezeAttemptPending = false;
  let pendingHash: string | undefined;
  const code = ts.transpileModule(readFileSync(join(__dirname, "FreezeAndBurnSys.tsx"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText;
  const freezeExports: any = {};
  new Function("require", "exports", code + "\nexports.TestFreeze = FreezeAndBurn;")((name: string) => {
    if (name === "react-query") return { useIsMutating: () => count, useQueryClient: () => ({ isMutating: () => count }) };
    if (name === "../context/TransferContext") return { useTransfer: () => ({ transfer: { id: "transfer-1", logs: [], freezeAttemptPending }, saveTransfer: jest.fn() }) };
    if (name === "../hooks/useFreezeAndBurn") return { useFreezeAndBurn: () => ({ mutate: freeze, isError: signError, pendingHash, isLoading: false, error: "RPC disconnected" }) };
    if (name === "../pending-freeze-burn") return require("../pending-freeze-burn");
    if (name === "../NEVMStepWrapepr" || name === "./RecoverFreezeBurn") return { __esModule: true, default: () => null };
    return require(name);
  }, freezeExports);
  beforeEach(() => { count = 0; signError = false; freezeAttemptPending = false; pendingHash = undefined; freeze.mockClear(); });
  it.each([false, true])("disables %s error-state signing and rechecks pending state before any signature", (error) => {
    signError = error; count = 1;
    const element = freezeExports.TestFreeze({ successStatus: "confirm-freeze-burn-sys" });
    const button = (error ? element.props.children[0].props.action : element.props.children[2]).props.children;
    expect(button.props.disabled).toBe(true); button.props.onClick();
    expect(freeze).not.toHaveBeenCalled();
    count = 0;
    const earlier = freezeExports.TestFreeze({ successStatus: "confirm-freeze-burn-sys" });
    const earlierButton = (error ? earlier.props.children[0].props.action : earlier.props.children[2]).props.children;
    count = 1; earlierButton.props.onClick();
    expect(freeze).not.toHaveBeenCalled();
  });
  it.each([false, true])("offers only recovery for a server-recorded attempt (sign error=%s)", error => {
    freezeAttemptPending = true; signError = error;
    const element = freezeExports.TestFreeze({ successStatus: "confirm-freeze-burn-sys" });
    expect(renderToStaticMarkup(element)).toContain("Check wallet activity");
    expect(renderToStaticMarkup(element)).not.toContain("<button");
    expect(element.props.children[1].props.transferId).toBe("transfer-1");
    pendingHash = "0x" + "12".repeat(32); signError = false;
    expect(renderToStaticMarkup(freezeExports.TestFreeze({ successStatus: "confirm-freeze-burn-sys" })))
      .toContain("Resume submitted burn");
  });
  it("retries signing without saving wallet errors as transfer progress", () => {
    signError = true;
    const element = freezeExports.TestFreeze({ successStatus: "confirm-freeze-burn-sys" });
    element.props.children[0].props.action.props.children.props.onClick();
    expect(freeze).toHaveBeenCalledWith(undefined, { onSuccess: expect.any(Function), onError: expect.any(Function) });
  });
});

describe("persisted error recovery routing", () => {
  const recover = () => null;
  const steps = new Map<string, () => null>();
  let transfer: any;
  const code = ts.transpileModule(readFileSync(join(__dirname, "../StepSwitch.tsx"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText;
  const switchExports: any = {};
  new Function("require", "exports", code)((name: string) => {
    if (name === "./context/TransferContext") return { useTransfer: () => ({ transfer }) };
    if (name === "./Steps/RecoverFreezeBurn") return { __esModule: true, default: recover };
    if (name.startsWith("./Steps/")) {
      if (!steps.has(name)) steps.set(name, () => null);
      return { __esModule: true, default: steps.get(name) };
    }
    return require(name);
  }, switchExports);
  it("offers only recovery, not new signing, for a persisted NEVM error", () => {
    transfer = { type: "nevm-to-sys", status: "error", id: "transfer-1", logs: [], freezeRecoveryAllowed: true };
    const element = switchExports.default({});
    expect(element.type).toBe(recover); expect(element.props.transferId).toBe("transfer-1");
    transfer = { ...transfer, type: "sys-to-nevm" };
    expect(switchExports.default({})).toBeNull();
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
