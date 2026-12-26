import { useConstants } from "@contexts/useConstants";
import { createContext, useContext, useEffect, useState } from "react";
import Web3 from "utils/web3";

const Web3Context = createContext(new Web3());

export const useWeb3 = () => useContext(Web3Context);

type Props = {
  children: React.ReactNode;
};

export const Web3Provider: React.FC<Props> = ({ children }) => {
  const [web3, setWeb3] = useState<Web3>(new Web3(Web3.givenProvider));

  const { constants } = useConstants();
  useEffect(() => {
    // A WalletConnect grant is for the two Frame methods only. Reads use
    // the same configured RPC as the bridge, without a signing provider.
    if (constants?.frameDepositsOnly) {
      setWeb3(new Web3(constants.rpc.nevm));
      return;
    }
    if (!window?.ethereum) {
      return;
    }
    setWeb3(new Web3(window.ethereum));
  }, [constants?.frameDepositsOnly, constants?.rpc.nevm]);

  return <Web3Context.Provider value={web3}>{children}</Web3Context.Provider>;
};
