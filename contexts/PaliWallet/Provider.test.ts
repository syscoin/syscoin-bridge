import { expect, jest, test } from "@jest/globals";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { utils } from "syscoinjs-lib";
import Provider, { type IPaliWalletContext } from "./Provider";

jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));

const accountKey = utils.bitcoinjs.bip32.fromSeed(Buffer.alloc(32, 1));
const hd = accountKey.neutered().toBase58();
const receive = utils.bitcoinjs.address.toBech32(Buffer.alloc(20, 1), 0, "sys");
const payment = utils.paymentAddressFromCommitment("42".repeat(32), utils.syscoinNetworks.mainnet);

test.each<[string, string, string, boolean]>([
  ["ordinary", receive, hd, true],
  ["Ledger", receive, hd, false],
  ["Trezor", receive, hd, false],
  ["unknown funding account", receive, "unknown", false],
  ["unrecognized address", "sys1zbad", hd, false],
  ["uppercase payment", payment.toUpperCase(), hd, false],
  ["payment", payment, payment, false],
  ["payment address only", payment, hd, false],
  ["payment identifier only", receive, payment, false],
])("legacy Pali %s partial signing", (label, main, xpub, partial) => {
  const account = { address: { main }, xpub, isLedgerWallet: label === "Ledger", isTrezorWallet: label === "Trezor" };
  const state = jest.spyOn(React, "useState");
  const noop = jest.fn();
  state.mockReturnValueOnce([undefined, noop]).mockReturnValueOnce([true, noop])
    .mockReturnValueOnce([xpub, noop]).mockReturnValueOnce([{ accounts: [account], activeNetwork: "main" }, noop]);
  try {
    const Session = () => {
      const { props } = Provider({ children: null }) as React.ReactElement<{ value: IPaliWalletContext }>;
      expect(props.value.connectedAccount).toBe(main);
      expect(props.value.xpubAddress).toBe(xpub);
      expect(props.value.supportsPartialUtxoSigning).toBe(partial);
      return null;
    };
    renderToStaticMarkup(React.createElement(Session));
  } finally { state.mockRestore(); }
});
