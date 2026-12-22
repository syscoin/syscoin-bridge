import { compareSyscoinAmounts } from "utils/syscoin-amount";
import { Typography } from "@mui/material";
import { GridColDef } from "@mui/x-data-grid";
import ReceivedNevmPayout from "components/Bridge/Steps/ReceivedNevmPayout";
import { getTransferSourceAsset, isNevmPayoutSubmitted, isObservedPayoutFinalizing } from "utils/transfer-progress";

const formatStatus = (value: unknown) =>
  String(value)
    .split("-")
    .map((word) => {
      if (["sys", "sysx", "nevm", "utxo"].includes(word)) {
        return word.toUpperCase();
      }
      return `${word.charAt(0).toUpperCase()}${word.slice(1)}`;
    })
    .join(" ");

const DateField: React.FC<{ value: number }> = ({ value }) => {
  if (!value) {
    return (
      <Typography variant="body2" color="GrayText">
        —
      </Typography>
    );
  }
  return (
    <Typography variant="body1">{new Date(value).toLocaleString()}</Typography>
  );
};

export const TRANSFER_COLUMNS: GridColDef[] = [
  {
    field: "type",
    headerName: "Route",
    renderCell: ({ value }) =>
      value === "sys-to-nevm" ? "UTXO → NEVM" : "NEVM → UTXO",
  },
  {
    field: "amount",
    headerName: "Amount",
    sortComparator: compareSyscoinAmounts,
    renderCell: ({ value, row }) => `${value} ${getTransferSourceAsset(row)}`,
  },
  {
    field: "utxoAddress",
    headerName: "UTXO Account",
    width: 320,
  },
  {
    field: "nevmAddress",
    headerName: "NEVM Account",
    width: 300,
  },
  {
    field: "status",
    headerName: "Status",
    renderCell: ({ value, row }) => {
      if (row.utxoFinalityPending) return "Syscoin finality pending";
      if (isObservedPayoutFinalizing(row)) {
        return <ReceivedNevmPayout transactionHash={row.payoutTransactionHash} compact />;
      }
      let color = "inherit";
      if (value === "completed") {
        color = "green";
      }
      if (value === "error") {
        color = "error";
      }
      return (
        <Typography variant="body1" color={color}>
          {isNevmPayoutSubmitted(row) ? "Payout pending" : formatStatus(value)}
        </Typography>
      );
    },
  },
  {
    field: "createdAt",
    headerName: "Created",
    width: 200,
    renderCell: ({ value }) => <DateField value={value} />,
  },
  {
    field: "updatedAt",
    headerName: "Updated",
    width: 200,
    renderCell: ({ value }) => <DateField value={value} />,
  },
];
