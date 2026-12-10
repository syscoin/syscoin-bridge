import mongoose from "mongoose";
import type { UtxoBroadcastConflict } from "api/services/sponsor-utxo-conflict";

export type SponsorWalletTransactionStatus = "pending" | "success" | "failed" | "user-funded";
export type SponsorWalletTransactionAction =
  | "submit-proofs"
  | "mint-sysx"
  | "burn-sysx";

export const SponsorWalletTransactionCollectionName =
  "sponsorwallettransactions";

export interface ISponsorWalletTransaction extends mongoose.Document {
  transferId: string;
  action: SponsorWalletTransactionAction;
  sourceTxHash?: string;
  sponsorProtocolVersion?: number;
  walletBurnVersion?: number;
  walletBurnPsbt?: string;
  walletId: string;
  status: SponsorWalletTransactionStatus;
  reservationOwner?: string;
  reservationExpiresAt?: Date;
  reservationPhase?: "reserved" | "signing" | "broadcasting" | "submitted" | "conflicted";
  utxoReservationKey?: string;
  utxoBroadcastConflict?: UtxoBroadcastConflict & { sponsoredTxid: string };
  broadcastAt?: Date;
  broadcastAttempts?: number;
  createdAt: Date;
  updatedAt: Date;
  transaction: {
    hash: string;
    rawData: string;
    confirmedHash: string;
    nonce: number;
    /** Set on new outbound UTXO burns before the first possible network send. */
    broadcastAttempted?: boolean;
    /** P2MR verifier profile used for the prepared and signed outbound burn. */
    p2mrPaymentSuite?: "legacy-shake" | "shrincs-sha256-v1";
  };
}

const SponsorWalletTransactionSchema =
  new mongoose.Schema<ISponsorWalletTransaction>(
    {
      transferId: {
        type: String,
        required: true,
      },
      action: {
        type: String,
        required: true,
        default: "submit-proofs",
      },
      sourceTxHash: {
        type: String,
      },
      sponsorProtocolVersion: {
        type: Number,
      },
      walletBurnVersion: Number,
      walletBurnPsbt: String,
      walletId: {
        type: String,
      },
      status: {
        type: String,
        default: "pending",
      },
      transaction: {
        type: Object,
        default: {},
      },
      reservationOwner: {
        type: String,
      },
      reservationExpiresAt: {
        type: Date,
      },
      reservationPhase: {
        type: String,
        enum: ["reserved", "signing", "broadcasting", "submitted", "conflicted"],
      },
      utxoReservationKey: {
        type: String,
      },
      utxoBroadcastConflict: {
        type: Object,
      },
      broadcastAt: {
        type: Date,
      },
      broadcastAttempts: {
        type: Number,
        default: 0,
      },
    },
    { timestamps: true }
  );

SponsorWalletTransactionSchema.index(
  { transferId: 1, action: 1 },
  { unique: true }
);
SponsorWalletTransactionSchema.index({ utxoReservationKey: 1, reservationPhase: 1 });
// Existing sponsorship retries read a bounded nonce range for one wallet.
// Include older durable rows with a source hash as well as V2 rows.
SponsorWalletTransactionSchema.index({ walletId: 1, action: 1, "transaction.nonce": 1 });
// One sponsorship per (action, source chain tx). Required for submit-proofs so
// the same burn cannot be sponsored under many transferId aliases.
// Named explicitly; ensureSponsorIndexes drops prior same-key variants.
SponsorWalletTransactionSchema.index(
  { action: 1, sourceTxHash: 1 },
  {
    name: "action_1_sourceTxHash_1_v2",
    unique: true,
    partialFilterExpression: {
      sourceTxHash: { $type: "string" },
    },
  }
);
// Serialize NEVM sponsor nonce commits across concurrent API workers. A raw
// transaction must be durable under this index before the server broadcasts it.
SponsorWalletTransactionSchema.index(
  { walletId: 1, "transaction.nonce": 1 },
  {
    name: "walletId_1_transaction_nonce_1_submit_proofs_v2",
    unique: true,
    partialFilterExpression: {
      action: "submit-proofs",
      sponsorProtocolVersion: 2,
      walletId: { $type: "string" },
      "transaction.nonce": { $type: "number" },
    },
  }
);

const generateModel = () =>
  mongoose.model("SponsorWalletTransaction", SponsorWalletTransactionSchema);

let model: ReturnType<typeof generateModel> =
  mongoose.models.SponsorWalletTransaction;

if (!model) {
  model = generateModel();
}

export default model;
