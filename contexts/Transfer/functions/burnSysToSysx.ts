import { syscoin, utils as syscoinUtils } from "syscoinjs-lib";
import { toSyscoinBaseUnits } from "utils/syscoin-amount";
import { exportPsbtWithPrevouts } from "utils/psbt-prevouts";
import { SYSX_ASSET_GUID, WALLET_BURN_FEE_RATE } from "../constants";

export const burnSysToSysx = async (
  syscoinInstance: syscoin,
  amount: string,
  fundingAccount: string,
  sysAddress: string,
  paymentStatus?: object
) => {
  const feeRate = new syscoinUtils.BN(WALLET_BURN_FEE_RATE);
  const txOpts = { rbf: true, ...(paymentStatus && { shrincsPayment: { status: paymentStatus, addresses: [fundingAccount] } }) };
  const assetGuid = SYSX_ASSET_GUID;
  const assetChangeAddress = sysAddress;
  const assetMap = new Map([
    [
      assetGuid,
      {
        changeAddress: assetChangeAddress,
        outputs: [
          {
            value: new syscoinUtils.BN(toSyscoinBaseUnits(amount)),
            address: assetChangeAddress,
          },
        ],
      },
    ],
  ]);
  const res = await syscoinInstance.syscoinBurnToAssetAllocation(
    txOpts,
    assetMap,
    assetChangeAddress,
    feeRate,
    fundingAccount
  );
  if (!res) {
    throw new Error("Unable to create the SYS burn transaction");
  }
  return exportPsbtWithPrevouts(res.psbt, res.assets);
};

export default burnSysToSysx;
