import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Typography } from "@mui/material";
import { QRCodeSVG } from "qrcode.react";
import { usePaliWallet } from "@contexts/PaliWallet/usePaliWallet";
import { paliMobileLink } from "@contexts/PaliWallet/mobile-wallet";

/** Direct Pali pairing, not an Explorer directory picker or a claim about peer identity. */
export default function PaliMobile() {
  const { mobileAvailable, mobileSelected, mobileState, connectMobile, disconnectMobile } = usePaliWallet();
  if (!mobileAvailable && !mobileSelected) return null;
  const { connecting, pairing, account, error } = mobileState ?? {};
  return (
    <Box sx={{ my: 2 }}>
      {error && <Alert severity="warning" sx={{ mb: 1 }}>{error}</Alert>}
      {mobileSelected && !connecting && (
        <Button onClick={disconnectMobile}>Disconnect Pali Mobile</Button>
      )}
      {mobileAvailable && !account && (
        <Button variant="outlined" onClick={() => void connectMobile?.()} disabled={connecting}>
          Connect Pali Mobile (UTXO)
        </Button>
      )}
      <Dialog open={Boolean(connecting)} onClose={disconnectMobile} fullWidth maxWidth="xs">
        <DialogTitle>Connect Pali Mobile</DialogTitle>
        <DialogContent sx={{ textAlign: "center" }}>
          {pairing ? (
            <>
              <Typography sx={{ mb: 2 }}>Scan this code in Pali Wallet and approve one Syscoin UTXO account.</Typography>
              <Box sx={{ display: "inline-flex", maxWidth: "100%", bgcolor: "white", p: 1 }}>
                <QRCodeSVG value={pairing} size={200} title="Pali Wallet WalletConnect pairing code" />
              </Box>
              <Box sx={{ mt: 2 }}><Button href={paliMobileLink(pairing)}>Open Pali Wallet</Button></Box>
            </>
          ) : (
            <Typography>Checking the Syscoin network and preparing the connection…</Typography>
          )}
          <Typography variant="body2" sx={{ mt: 2 }}>This connects your UTXO account. The NEVM wallet is separate.</Typography>
        </DialogContent>
        <DialogActions><Button onClick={disconnectMobile}>Cancel</Button></DialogActions>
      </Dialog>
    </Box>
  );
}
