import { Box, Typography } from "@mui/material";
import WalletListPaliWallet from "./PaliWallet";
import PaliMobile from "./PaliMobile";
import WalletListMetamask from "./MetaMask";

const WalletList: React.FC = () => {
  return (
    <Box>
      <Typography variant="body2">Connect wallets</Typography>
      <WalletListPaliWallet />
      <PaliMobile />
      <WalletListMetamask />
    </Box>
  );
};

export default WalletList;
