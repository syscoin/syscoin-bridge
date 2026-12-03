import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { readFileSync } from "fs";
import { join } from "path";
import React from "react";
import ts from "typescript";
import type { ObservedPayoutWatch } from "utils/transfer-progress";

let page: number;
let queryResult: {
  data?: { transfers: unknown[]; hasMore: boolean };
  error?: Error;
  isFetching?: boolean;
};
let loadHistory: (context: { signal?: AbortSignal }) => Promise<unknown>;
let queryKey: unknown;
let refetchInterval: (history?: { transfers: unknown[] }) => number | false;
let activeQuery: { state: { data?: { transfers: unknown[] } } };
const payoutWatch = { current: { ids: new Set<string>() } as ObservedPayoutWatch };
const setPage = jest.fn<(page: number) => void>();

// Compile JSX for this component in the Jest node environment.
const compiled = ts.transpileModule(readFileSync(join(__dirname, "DataGrid.tsx"), "utf8"), {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    jsx: ts.JsxEmit.ReactJSX,
    esModuleInterop: true,
  },
}).outputText;
const componentExports: Record<string, any> = {};
new Function("require", "exports", compiled)((name: string) => {
  if (name === "react") return { ...React, useState: () => [page, setPage], useRef: () => payoutWatch };
  if (name === "react-query") {
    return {
      useQuery: (key: unknown, query: typeof loadHistory, options: { refetchInterval: (data: unknown, query: typeof activeQuery) => number | false }) => {
        if (JSON.stringify(key) !== JSON.stringify(queryKey)) activeQuery = { state: {} };
        refetchInterval = (data) => {
          activeQuery.state.data = data;
          return options.refetchInterval(queryResult.data, activeQuery);
        };
        queryKey = key;
        loadHistory = query;
        return queryResult;
      },
    };
  }
  if (name === "@mui/x-data-grid") return { DataGrid: () => null };
  if (name === "./columns") return { TRANSFER_COLUMNS: [] };
  return require(name);
}, componentExports);

const localItems = [{ id: "local-transfer" }];
const renderGrid = (xpub = "private-account") => componentExports.default({
  nevm: "nevm-account",
  utxoAddress: "syscoin-address",
  utxoXpub: xpub,
  version: "v2",
  isFullyConnected: true,
  items: localItems,
});

describe("wallet transfer history", () => {
  beforeEach(() => {
    page = 1;
    queryResult = {};
    queryKey = undefined;
    payoutWatch.current = { ids: new Set() };
    setPage.mockClear();
  });

  afterEach(() => { jest.restoreAllMocks(); });

  it("queries the requested page with the account key only in the POST body", async () => {
    page = 2;
    const transfers = [{ id: "remote-transfer" }];
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(
      new Response(JSON.stringify(transfers), {
        headers: { "X-Bridge-Has-More": "1" },
      })
    );
    renderGrid();

    await expect(loadHistory({})).resolves.toEqual({ transfers, hasMore: true });
    expect(fetchMock).toHaveBeenCalledWith("/api/transfer", expect.objectContaining({
      method: "POST",
      cache: "no-store",
      credentials: "same-origin",
      body: JSON.stringify({
        nevm: "nevm-account",
        utxoAddress: "syscoin-address",
        utxoXpub: "private-account",
        version: "v2",
        page: 2,
      }),
    }));
    expect(JSON.stringify(queryKey)).not.toContain("private-account");
  });

  it("polls one visible history page only while a payout on it awaits finality", () => {
    const observed = { id: "paid", type: "sys-to-nevm", status: "finalizing", payoutTransactionHash: `0x${"a".repeat(64)}` };
    queryResult = { data: { transfers: [observed], hasMore: false }, isFetching: true };
    const [, , grid] = renderGrid().props.children;
    expect(grid.props.loading).toBeFalsy();
    expect(refetchInterval(queryResult.data)).toBe(30_000);
    expect(refetchInterval({ transfers: [{ ...observed, status: "completed" }] })).toBe(false);
    expect(refetchInterval({ transfers: [{ ...observed, payoutTransactionHash: undefined }] })).toBe(30_000);
    expect(refetchInterval({ transfers: [{ ...observed, type: "nevm-to-sys", payoutTransactionHash: undefined }] })).toBe(false);
    expect(refetchInterval()).toBe(false);
    queryResult.error = new Error("Refresh unavailable");
    expect(renderGrid().props.children[2].props.rows).toEqual([observed]);
  });

  it("keeps checking the same page through an orphan and a winning replacement, then stops", () => {
    const row = { id: "paid", type: "sys-to-nevm", status: "submit-proofs" };
    const unrelated = { ...row, id: "unrelated" };
    const included = { ...row, status: "finalizing", payoutTransactionHash: `0x${"a".repeat(64)}` };
    const replacement = { ...included, payoutTransactionHash: `0x${"b".repeat(64)}` };
    renderGrid();
    expect(refetchInterval({ transfers: [row, unrelated] })).toBe(false);
    expect(refetchInterval({ transfers: [{ ...row, payoutLookupAvailable: true }] })).toBe(30_000);
    expect(payoutWatch.current.ids.size).toBe(0);
    for (const visible of [included, row, replacement]) {
      expect(refetchInterval({ transfers: [visible, unrelated] })).toBe(30_000);
      expect(Array.from(payoutWatch.current.ids)).toEqual([row.id]);
    }
    expect(refetchInterval({ transfers: [{ ...replacement, status: "completed" }, unrelated] })).toBe(false);
    expect(refetchInterval({ transfers: [row] })).toBe(false);
  });

  it("forgets payouts removed from the page or when the page or account changes", () => {
    const row = { id: "paid", type: "sys-to-nevm", status: "submit-proofs" };
    const watched = { transfers: [{ ...row, status: "finalizing", payoutTransactionHash: `0x${"a".repeat(64)}` }] };
    queryResult.data = { ...watched, hasMore: true };
    renderGrid();
    expect(refetchInterval(watched)).toBe(30_000);
    expect(refetchInterval({ transfers: [] })).toBe(false);
    expect(refetchInterval({ transfers: [row] })).toBe(false);
    expect(refetchInterval(watched)).toBe(30_000);
    page = 2;
    renderGrid();
    // React Query still displays the last page until the new request finishes.
    expect(refetchInterval()).toBe(false);
    expect(refetchInterval({ transfers: [row] })).toBe(false);
    expect(refetchInterval(watched)).toBe(30_000);
    renderGrid("different-account");
    expect(refetchInterval({ transfers: [row] })).toBe(false);
  });

  it("retains local history when a remote page fails", () => {
    queryResult = { error: new Error("Unavailable") };
    const [, localLabel, grid] = renderGrid().props.children;
    expect(localLabel.props.children).toBe("Transfers stored in this browser");
    expect(grid.props.rows).toBe(localItems);
  });

  it("lets the user page through the selected wallet's results", () => {
    page = 2;
    queryResult = { data: { transfers: [{ id: "remote-transfer" }], hasMore: true } };
    const [, localLabel, grid, controls] = renderGrid().props.children;
    expect(localLabel).toBe(false);
    const [previous, , next] = controls.props.children;
    expect(grid.props.rows).toEqual(queryResult.data?.transfers);
    expect(previous.props.disabled).toBe(false);
    expect(next.props.disabled).toBe(false);
    previous.props.onClick();
    next.props.onClick();
    expect(setPage.mock.calls).toEqual([[1], [3]]);
  });
});
