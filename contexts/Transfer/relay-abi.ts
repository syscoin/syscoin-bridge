import { AbiItem } from "web3-utils";

export const relayAbi: AbiItem[] = [
  {
    inputs: [
      {
        internalType: "uint64",
        name: "_blockNumber",
        type: "uint64",
      },
      {
        internalType: "bytes",
        name: "_txBytes",
        type: "bytes",
      },
      {
        internalType: "uint256",
        name: "_txIndex",
        type: "uint256",
      },
      {
        internalType: "uint256[]",
        name: "_txSiblings",
        type: "uint256[]",
      },
      {
        internalType: "bytes",
        name: "_syscoinBlockHeader",
        type: "bytes",
      },
      {
        internalType: "bytes",
        name: "_coinbaseTxBytes",
        type: "bytes",
      },
      {
        internalType: "uint256[]",
        name: "_coinbaseSiblings",
        type: "uint256[]",
      },
    ],
    name: "relayTx",
    outputs: [
      {
        internalType: "uint256",
        name: "",
        type: "uint256",
      },
    ],
    stateMutability: "nonpayable",
    type: "function",
  },
  {
    inputs: [],
    name: "minimumNEVMBlockNumber",
    outputs: [{ name: "", type: "uint64" }],
    stateMutability: "view",
    type: "function",
  },
];

export default relayAbi;
