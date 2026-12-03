import {
  usePaliWallet,
  usePaliWalletV2,
} from "@contexts/PaliWallet/usePaliWallet";
import { useConstants } from "@contexts/useConstants";
import { Button } from "@mui/material";
import { isP2mrPaymentAddress, isValidSyscoinAddress } from "utils/utxo-account";
import { resolveSyscoinIsTestnet } from "utils/network-config";
import { useTransfer } from "./context/TransferContext";

type UTXOStepWrapperProps = {
  children: React.ReactNode;
};

const UTXOStepWrapper: React.FC<UTXOStepWrapperProps> = ({ children }) => {
  const { constants } = useConstants();
  const { transfer } = useTransfer();
  const { version, connectedAccount, xpubAddress, connectWallet } = usePaliWallet();

  const { isBitcoinBased, switchTo, changeAccount } = usePaliWalletV2();

  if (version === "v2" && !isBitcoinBased) {
    return (
      <Button variant="contained" onClick={() => switchTo("bitcoin")}>
        Switch to Syscoin UTXO
      </Button>
    );
  }

  if (!connectedAccount) {
    return (
      <Button onClick={() => connectWallet()}>Connect Pali Wallet</Button>
    );
  }

  if (
    !isValidSyscoinAddress(connectedAccount, resolveSyscoinIsTestnet(constants)) ||
    (isP2mrPaymentAddress(xpubAddress) && xpubAddress !== transfer.utxoAddress) ||
    (isP2mrPaymentAddress(transfer.utxoXpub) && (xpubAddress !== transfer.utxoXpub || connectedAccount !== transfer.utxoAddress))
  ) {
    return (
      <>
        <Button variant="contained" onClick={changeAccount}>
          Switch Account
        </Button>
      </>
    );
  }
  return <>{children}</>;
};

export default UTXOStepWrapper;
