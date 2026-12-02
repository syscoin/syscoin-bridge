import { syscoin, utils as syscoinUtils } from "syscoinjs-lib";
import { toSyscoinBaseUnits } from "utils/syscoin-amount";
import { exportPsbtWithPrevouts } from "utils/psbt-prevouts";
import { SYSX_ASSET_GUID } from "../constants";

export const burnSysx = async (
  syscoinInstance: syscoin,
  amount: string,
  assetGuid = SYSX_ASSET_GUID,
  sysChangeAddress: string,
  fundingAccount: string,
  ethAddressStripped: string
) => {
  const feeRate = new syscoinUtils.BN(10);
  const txOpts = { rbf: true };
  const assetOpts = { ethaddress: Buffer.from(ethAddressStripped, "hex") };
  const assetChangeAddress = sysChangeAddress;
  const assetMap = new Map([
    [
      assetGuid,
      {
        changeAddress: assetChangeAddress,
        outputs: [
          {
            value: new syscoinUtils.BN(toSyscoinBaseUnits(amount)),
            address: sysChangeAddress,
          },
        ],
      },
    ],
  ]);
  console.log("burnSysx", {
    feeRate,
    txOpts,
    assetOpts,
    assetChangeAddress,
    assetMap,
  });
  const res = await syscoinInstance.assetAllocationBurn(
    assetOpts,
    txOpts,
    assetMap,
    sysChangeAddress,
    feeRate,
    fundingAccount
  );
  if (!res) {
    throw new Error("Unable to create the SYSX burn transaction", {
      cause: res,
    });
  }
  return exportPsbtWithPrevouts(res.psbt, res.assets);
};

export default burnSysx;
