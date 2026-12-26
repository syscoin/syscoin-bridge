import { useNEVM } from "@contexts/ConnectedWallet/NEVMProvider";
import { paliMobileLink } from "@contexts/PaliWallet/mobile-wallet";
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Typography } from "@mui/material";
import { QRCodeSVG } from "qrcode.react";

export default function PaliFrameMobile() {
  const { frameMobile } = useNEVM();
  if (!frameMobile) return null;
  const { state: { error, connecting, pairing, connected }, connect, disconnect } = frameMobile;
  return <>
    {error && <Alert severity="warning">{error}</Alert>}
    {connected ? <Button onClick={disconnect}>Disconnect NEVM mobile wallet</Button> :
      <Button variant="outlined" disabled={connecting} onClick={connect}>Connect Pali Mobile (NEVM)</Button>}
    <Dialog open={Boolean(connecting)} onClose={disconnect} fullWidth maxWidth="xs">
      <DialogTitle>Connect Pali Mobile to NEVM</DialogTitle>
      <DialogContent sx={{ textAlign: "center" }}>
        {pairing ? <>
          <Typography sx={{ mb: 2 }}>In Pali, select the NEVM network and scan this code. Connect your Syscoin UTXO account separately.</Typography>
          <Box sx={{ display: "inline-flex", maxWidth: "100%", bgcolor: "white", p: 1 }}>
            <QRCodeSVG value={pairing} size={200} title="Pali NEVM pairing code" />
          </Box>
          <Box sx={{ mt: 2 }}><Button href={paliMobileLink(pairing)}>Open Pali Wallet</Button></Box>
        </> : <Typography>Approve the connection and share your Frame address in Pali.</Typography>}
      </DialogContent>
      <DialogActions><Button onClick={disconnect}>Cancel</Button></DialogActions>
    </Dialog>
  </>;
}
