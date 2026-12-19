import PaliFrameMobile from "components/WalletList/PaliFrameMobile";
import { useConstants } from "@contexts/useConstants";
import { useNEVM } from "@contexts/ConnectedWallet/NEVMProvider";
import { usePaliWalletV2 } from "@contexts/PaliWallet/usePaliWallet";
import { Alert, Button } from "@mui/material";
import { isAddress as isValidEthereumAddress } from "ethers/address";
import { useTransfer } from "./context/TransferContext";
import { useState } from "react";

type Props = {
  children: React.ReactNode;
};

const NEVMStepWrapper: React.FC<Props> = ({ children }) => {
  const { version, isBitcoinBased, switchTo, isEVMInjected } =
    usePaliWalletV2();

  const {
    connect,
    frameError,
    frameMobile,
    account,
    expectedChainId,
    isExpectedChain,
    switchToMainnet,
  } = useNEVM();
  const { transfer } = useTransfer();
  const { constants } = useConstants();
  const nevmAccount = account ?? transfer.nevmAddress ?? "";
  const hasNevmAccount = nevmAccount !== "";
  const [hasSwitched, setHasSwitched] = useState(false);

  // The bridge RPC can observe already submitted Frames without asking
  // either the original signer or a third-party payout observer to reconnect.
  if (constants?.frameDepositsOnly && transfer.status !== "freeze-burn-sys" && transfer.status !== "submit-proofs") {
    return <>{children}</>;
  }
  if (!expectedChainId) {
    return <Alert severity="error">NEVM network is not configured.</Alert>;
  }

  // Only show switch button if we haven't switched yet and Pali is in UTXO mode
  if (!frameMobile?.state.connected && version === "v2" && isBitcoinBased && isEVMInjected && !hasSwitched) {
    const handleSwitch = async () => {
      try {
        await switchTo("ethereum");
        // Mark as switched immediately - Pali has switched even if our state hasn't updated yet
        setHasSwitched(true);
      } catch (error) {
        console.error("Failed to switch to NEVM:", error);
      }
    };

    return (
      <><Button variant="contained" onClick={handleSwitch}>
        Switch to Syscoin NEVM
      </Button><PaliFrameMobile /></>
    );
  }

  if (constants?.frameDepositsOnly && (!account || account.toLowerCase() !== transfer.nevmAddress?.toLowerCase())) {
    return <>
      {frameError && <Alert severity="error">{frameError}</Alert>}
      <PaliFrameMobile />
      <Button onClick={connect}>Connect the Pali Frame account for this transfer</Button>
    </>;
  }

  if (!hasNevmAccount) {
    return <Button onClick={connect}>Connect NEVM Wallet</Button>;
  }

  if (!isValidEthereumAddress(nevmAccount)) {
    return (
      <>
        <Button variant="contained" onClick={connect}>
          Switch Account
        </Button>
      </>
    );
  }

  if (!isExpectedChain) {
    return (
      <Button variant="contained" onClick={switchToMainnet}>
        Switch to NEVM Network
      </Button>
    );
  }
  return <>{children}</>;
};

export default NEVMStepWrapper;
