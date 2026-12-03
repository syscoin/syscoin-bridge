import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { useQuery } from "react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { utils } from "syscoinjs-lib";
import { getLiveUtxoTransaction } from "utils/live-utxo-transaction";
import { useUtxoTransaction } from "./useUtxoTransaction";

jest.mock("react-query", () => ({ useQuery: jest.fn() }));
jest.mock("@contexts/useConstants", () => ({ useConstants: () => ({ constants: { rpc: { utxo: "https://blockbook.test" } } }) }));
jest.mock("utils/live-utxo-transaction", () => ({ getLiveUtxoTransaction: jest.fn() }));

const txid = "ab".repeat(32);
function ConfirmationQuery({ confirmations }: { confirmations: number }) {
  useUtxoTransaction(txid, confirmations);
  return null;
}
const read = (confirmations: number) => {
  renderToStaticMarkup(createElement(ConfirmationQuery, { confirmations }));
  const [key, options] = (useQuery as jest.Mock<any>).mock.lastCall as [unknown, { queryFn: () => Promise<unknown> }];
  expect(key).toEqual(["utxo", "transaction", txid, confirmations]);
  return options.queryFn();
};

describe("bridge UTXO confirmation polling", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(utils, "fetchBackendRawTx").mockResolvedValue({ txid, confirmations: 10, vin: [] } as any);
  });

  it("keeps the confirmation screen pending when only the historical index reports a receipt", async () => {
    jest.mocked(getLiveUtxoTransaction).mockResolvedValue(undefined);
    await expect(read(0)).rejects.toThrow("not yet confirmed");
    await expect(read(1)).rejects.toThrow("not yet confirmed");
  });

  it("uses the current canonical depth for a cached receipt", async () => {
    jest.mocked(getLiveUtxoTransaction).mockResolvedValue({ txid, hex: "00", confirmations: 0 });
    await expect(read(1)).rejects.toThrow("not yet confirmed");
    await expect(read(0)).resolves.toMatchObject({ txid, confirmations: 0, vin: [] });
    jest.mocked(getLiveUtxoTransaction).mockResolvedValue({ txid, hex: "00", confirmations: 4 });
    await expect(read(1)).resolves.toMatchObject({ txid, confirmations: 4, vin: [] });
  });
});
