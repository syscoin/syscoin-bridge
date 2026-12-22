import { Alert, Box, Button, TextField, Typography } from "@mui/material";
import { useState, useSyncExternalStore } from "react";
import { useTransfer } from "../context/TransferContext";
import {
  confirmNoConversionSent,
  nativeConversionState,
  readPendingNativeConversion,
  recoverNativeConversion,
  pendingConversionId,
  subscribeNativeConversion,
} from "../pending-native-conversion";

type Props = {
  id: string;
  save: (tx: string) => void;
  preparing: boolean;
  children: React.ReactNode;
};

// Keep recovery outside the account gate. Only the normal, authenticated
// progress PATCH can validate the pasted ID and advance the transfer.
export default function NativeConversionRecovery({ id, save, children, preparing }: Props) {
  const { transfer, isSaving } = useTransfer();
  const [editing, setEditing] = useState(false);
  const [edit, setEdit] = useState<{ value: string; original?: string }>();
  const state = useSyncExternalStore(subscribeNativeConversion,
    () => nativeConversionState(id), () => nativeConversionState(id));
  const outboundBurn = transfer.type === "sys-to-nevm" && transfer.status === "burn-sysx";
  // Correcting a paste changes the ID without changing the "review" state.
  const readId = () => outboundBurn ? pendingConversionId(id) : undefined;
  const savedId = useSyncExternalStore(subscribeNativeConversion, readId, readId);
  if (transfer.viewOnly) return null;
  const conversion = outboundBurn ? "SYSX burn" : transfer.type === "sys-to-nevm" ? "SYS to SYSX" : "SYSX to SYS";
  if (state === "submitted") {
    return <Alert severity="info" action={<Button disabled={isSaving} onClick={() => {
      const receipt = readPendingNativeConversion(id);
      if (receipt) save(receipt.tx);
    }}>Save</Button>}>
      The {conversion} transaction ID was received. Save it to continue.
    </Alert>;
  }
  if (preparing || state === "busy") {
    return <Alert severity="info">
      Waiting for the {conversion} transaction. Check Pali Wallet.
      If Pali already sent it and this page keeps waiting, reload to recover the transaction ID.
    </Alert>;
  }
  if (state === "ready" && !editing && edit === undefined) {
    return <>
      {children}
      <Button onClick={() => setEditing(true)}>
        {outboundBurn ? "Recover existing burn" : `Recover an existing ${conversion} transaction`}
      </Button>
    </>;
  }
  const input = edit?.value ?? savedId ?? "";
  const tx = input.trim().toLowerCase();
  const valid = /^[0-9a-f]{64}$/.test(tx);
  const conflict = edit !== undefined && edit.original !== savedId && tx !== savedId;
  return <Box>
    {state === "review" && <Alert severity="warning" sx={{ mb: 1 }}>
      Check Pali before signing again. Wait for any pending request to finish.
    </Alert>}
    <Typography variant="body2" sx={{ overflowWrap: "anywhere", mb: 1 }}>
      In Pali Wallet, find the {conversion} transaction for {transfer.amount}{" "}
      {outboundBurn ? `SYSX to ${transfer.nevmAddress}` :
        `${transfer.type === "sys-to-nevm" ? "SYS" : "SYSX"} at ${transfer.utxoAddress}`}.
      Paste its Syscoin transaction ID to verify and save it without sending another transaction.
    </Typography>
    <TextField fullWidth label={outboundBurn ? "Existing SYSX burn transaction ID" : "Existing conversion transaction ID"} value={input}
      onChange={event => setEdit({ value: event.target.value, original: edit ? edit.original : savedId })}
      disabled={isSaving}
      error={Boolean(input) && !valid} helperText="Enter 64 hexadecimal characters." />
    {conflict && <Alert severity="warning" action={
      <Button disabled={isSaving} onClick={() => setEdit(undefined)}>
        {savedId ? "Use updated ID" : "Discard edit"}
      </Button>
    }>
      The saved burn ID changed in another tab. Check Pali before saving.
    </Alert>}
    <Button disabled={!valid || isSaving || conflict} onClick={() => {
      // The click can arrive before the browser delivers the storage event.
      if (!isSaving && !conflict && readId() === savedId) recoverNativeConversion(id, tx, save);
    }}>Verify and save</Button>
    {state === "review" ? (
      <Button disabled={isSaving || Boolean(tx) || conflict} onClick={() => {
        if (isSaving || tx || conflict || readId() !== savedId) return;
        confirmNoConversionSent(id);
        setEdit(undefined);
        setEditing(false);
      }}>I checked Pali and no transaction was sent</Button>
    ) : (
      <Button disabled={isSaving} onClick={() => { setEdit(undefined); setEditing(false); }}>Back</Button>
    )}
  </Box>;
}
