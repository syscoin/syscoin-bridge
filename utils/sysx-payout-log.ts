import type Web3 from "utils/web3";
import SyscoinERC20ManagerABI from "@contexts/Transfer/abi/SyscoinERC20Manager";
import { SYSX_ASSET_GUID } from "@contexts/Transfer/constants";

export const unfreezeEvent = SyscoinERC20ManagerABI.find((item) => item.name === "TokenUnfreeze")!;

export const isSysxPayoutLog = (
  abi: Web3["eth"]["abi"],
  log: { address: string; topics: string[]; data: string },
  manager: string | undefined,
  recipient: string | undefined,
  amountInBaseUnits: string
) => {
  return Boolean(manager && recipient && /^0x[\da-f]{40}$/i.test(recipient) &&
    log.address?.toLowerCase() === manager.toLowerCase() && log.topics?.length === 3 &&
    log.topics[0]?.toLowerCase() === abi.encodeEventSignature(unfreezeEvent) &&
    log.topics[1]?.toLowerCase() === abi.encodeParameter("uint64", SYSX_ASSET_GUID) &&
    log.topics[2]?.toLowerCase() === abi.encodeParameter("address", recipient.toLowerCase()) &&
    log.data?.toLowerCase() === abi.encodeParameter("uint256", amountInBaseUnits));
};
