import { describe, expect, it } from "@jest/globals";
import { QueryClient } from "react-query";
import { handleTransferAccessError, TransferAccessError } from "./transfer-access";

describe("lost transfer access", () => {
  it("ends actions only for the denied transfer even when an earlier read finishes late", async () => {
    const client = new QueryClient();
    const current = ["transfer", "current"];
    const other = ["transfer", "other"];
    const detail = { id: "current", status: "burn-sysx", viewOnly: false };
    client.setQueryData(current, detail);
    client.setQueryData(other, { ...detail, id: "other" });
    let finish!: (value: typeof detail) => void;
    const earlierRead = client.fetchQuery(current, () => new Promise<typeof detail>(resolve => { finish = resolve; }));

    handleTransferAccessError(client, new Error("Provider unavailable"));
    expect(client.getQueryData(current)).toEqual(detail);
    handleTransferAccessError(client, new TransferAccessError("current"));
    finish(detail);
    await earlierRead.catch(() => {});

    expect(client.getQueryData(current)).toEqual({ ...detail, viewOnly: true });
    expect(client.getQueryData(other)).toEqual({ ...detail, id: "other" });
    client.clear();
  });
});
