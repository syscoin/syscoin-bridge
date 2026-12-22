import { utils } from "syscoinjs-lib";

// A browser may still have an older bundle after the API has been upgraded.
export function hasFrameProofSupport() {
  return typeof utils.validateFrameReceipts === "function" &&
    typeof utils.decodeFrameTransaction === "function" && typeof utils.buildFrameEthProof === "function";
}

export const FRAME_PROOF_HEADER = "x-syscoin-frame-proof";
export const FRAME_PROOF_PROFILE = "native-p2mr-v1";
export const FRAME_CLIENT_REQUIRED = "Reload the bridge with a Frame-capable SDK before depositing SYS.";
