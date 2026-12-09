import { useConstants } from "@contexts/useConstants";
import { Alert, Link, Typography } from "@mui/material";

type Props = { transactionHash: string; compact?: boolean };

export default function ReceivedNevmPayout({ transactionHash, compact = false }: Props) {
  const { constants } = useConstants();
  const explorer = constants?.explorer.nevm;
  const link = explorer && (
    <Link href={`${explorer}/tx/${transactionHash}`} target="_blank" rel="noopener noreferrer"
      color="inherit" aria-label="View received payout transaction">
      {compact ? "Received" : "View transaction"}
    </Link>
  );
  if (compact) return <Typography color="success.main">{link || "Received"}</Typography>;
  return (
    <Alert severity="success">
      <Typography fontWeight="bold">Received</Typography>
      {link || <Typography variant="body2" sx={{ overflowWrap: "anywhere" }}>{transactionHash}</Typography>}
    </Alert>
  );
}
