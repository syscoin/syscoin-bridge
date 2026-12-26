import { expect, it } from "@jest/globals";
import { compareSyscoinAmounts } from "./syscoin-amount";

it("sorts SYS amounts at satoshi precision, keeping malformed records separate", () => {
  expect(["2", "20", "10", "100", "3", "0.01", "2.00000001"].sort(compareSyscoinAmounts))
    .toEqual(["0.01", "2", "2.00000001", "3", "10", "20", "100"]);
  expect(compareSyscoinAmounts("2.00000000", "2")).toBe(0);
  expect(compareSyscoinAmounts("9000000000.00000001", "9000000000.00000002")).toBe(-1);
  expect(compareSyscoinAmounts("", "0")).toBe(1);
});
