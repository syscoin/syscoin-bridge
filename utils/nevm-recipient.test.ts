import { expect, it } from "@jest/globals";
import { isValidNevmRecipient, nevmRecipientBytes } from "./nevm-recipient";

it.each(["0x", "0X"])("accepts a nonzero 20-byte %s recipient", prefix => {
  const address = prefix + "11".repeat(20);
  expect(isValidNevmRecipient(address)).toBe(true);
  expect(nevmRecipientBytes(address).toString("hex")).toBe("11".repeat(20));
});

it.each(["0x", "0X"])("rejects the %s zero recipient before burn construction", prefix => {
  const address = prefix + "00".repeat(20);
  expect(isValidNevmRecipient(address)).toBe(false);
  expect(() => nevmRecipientBytes(address)).toThrow("Invalid NEVM address");
});

it("validates browser recipients without a global Buffer", () => {
  const original = global.Buffer;
  (global as { Buffer?: typeof Buffer }).Buffer = undefined;
  try {
    for (const prefix of ["0x", "0X"]) {
      expect(isValidNevmRecipient(prefix + "11".repeat(20))).toBe(true);
      expect(isValidNevmRecipient(prefix + "00".repeat(20))).toBe(false);
    }
  } finally {
    global.Buffer = original;
  }
});
