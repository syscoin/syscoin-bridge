import { Alert, Box, Button, TextField, Typography } from "@mui/material";
import { useState } from "react";
import { useMutation, useQueryClient } from "react-query";
import { recoverExistingFreezeBurn } from "../recover-freeze-burn";

export default function RecoverFreezeBurn({ transferId, acceptsUserOperation }: { transferId: string; acceptsUserOperation: boolean }) {
  const [hash, setHash] = useState("");
  const [index, setIndex] = useState("");
  const validIndex = !acceptsUserOperation || !index || (/^\d+$/.test(index) && Number(index) <= 0xffffffff);
  const queryClient = useQueryClient();
  const recovery = useMutation(["recover-freeze-burn", transferId], () => recoverExistingFreezeBurn(transferId, hash.trim(), acceptsUserOperation && index ? Number(index) : undefined), {
    onSuccess: (transfer) => { queryClient.setQueryData(["transfer", transfer.id], transfer); },
  });
  return <Box sx={{ mt: 3 }}>
    <Typography>{acceptsUserOperation
      ? "Recover a confirmed freeze using its transaction hash or recent UserOperation hash. If several deposits match, enter the event’s position in the transaction receipt, starting at zero."
      : "Recover a confirmed freeze using its NEVM transaction hash."}</Typography>
    <TextField label={acceptsUserOperation ? "Freeze transaction or UserOperation hash" : "Freeze transaction hash"} value={hash}
      onChange={(event) => setHash(event.target.value)} fullWidth disabled={recovery.isLoading} />
    {acceptsUserOperation && <TextField label="Receipt event index (optional)" value={index} onChange={event => setIndex(event.target.value)} fullWidth disabled={recovery.isLoading} />}
    <Button disabled={recovery.isLoading || !validIndex || !/^0x[0-9a-f]{64}$/i.test(hash.trim())}
      onClick={() => recovery.mutate()}>{recovery.isLoading ? "Verifying transaction..." : "Recover existing transaction"}</Button>
    {recovery.isError && <Alert severity="error">{recovery.error instanceof Error ? recovery.error.message : "Unable to recover transfer"}</Alert>}
  </Box>;
}
