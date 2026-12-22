import { expect, test } from "@jest/globals";
import { COMMON_STATUS, ITransfer, SYS_TO_ETH_TRANSFER_STATUS } from "@contexts/Transfer/types";
import { passivelyCheckingPayout, observedPayoutPollInterval, PAYOUT_FINALITY_POLL_MS } from "./transfer-progress";

test.each([COMMON_STATUS.ERROR, "switch"] as const)("resume outbound %s without another burn", status => {
  const row: ITransfer = { type: "sys-to-nevm", id: "saved", status, amount: "10", agreedToTerms: true,
    logs: [], version:"v2", createdAt: 1, payoutLookupAvailable: true };
  expect(passivelyCheckingPayout(row, false)).toBe(true);
  expect(observedPayoutPollInterval({ids:new Set()}, {}, [row])).toBe(PAYOUT_FINALITY_POLL_MS);
  expect(passivelyCheckingPayout({...row,payoutLookupAvailable:false},false)).toBe(false);
  expect(passivelyCheckingPayout({...row,status:SYS_TO_ETH_TRANSFER_STATUS.SUBMIT_PROOFS},true)).toBe(false);
  expect(passivelyCheckingPayout({...row,status:COMMON_STATUS.COMPLETED},false)).toBe(false);
});
