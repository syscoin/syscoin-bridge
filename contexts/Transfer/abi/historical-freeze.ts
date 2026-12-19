import type { AbiItem } from "web3-utils";

// These descriptors are for identifying historical deposits and rejecting
// mixed receipts. Never expose these calls on the active vault contract.
export const historicalFreeze: AbiItem = {
  type: "function", name: "freezeBurn", inputs: [
    { name: "value", type: "uint256" }, { name: "assetAddr", type: "address" },
    { name: "tokenId", type: "uint256" }, { name: "syscoinAddr", type: "string" },
  ],
};

export const historicalFreezeERC20: AbiItem = {
  type: "function", name: "freezeBurnERC20", inputs: [
    { name: "value", type: "uint256" }, { name: "assetGuid", type: "uint64" },
    { name: "syscoinAddr", type: "string" },
  ],
};

export const historicalFreezeEvent: AbiItem = {
  type: "event", name: "TokenFreeze", anonymous: false, inputs: [
    { name: "assetGuid", type: "uint64", indexed: true }, { name: "freezer", type: "address", indexed: true },
    { name: "satoshiValue", type: "uint256", indexed: false }, { name: "syscoinAddr", type: "string", indexed: false },
  ],
};
