import mongoose from "mongoose";

export type SponsorUtxoReservationStatus =
  | "reserved"
  | "broadcasting"
  | "spent"
  | "released";

export interface ISponsorUtxoReservation extends mongoose.Document {
  key: string;
  transferId: string;
  txid: string;
  vout: number;
  status: SponsorUtxoReservationStatus;
  reservationOwner?: string;
  broadcastHash?: string;
  expiresAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const SponsorUtxoReservationSchema =
  new mongoose.Schema<ISponsorUtxoReservation>(
    {
      key: {
        type: String,
        required: true,
        unique: true,
      },
      transferId: {
        type: String,
        required: true,
      },
      txid: {
        type: String,
        required: true,
      },
      vout: {
        type: Number,
        required: true,
      },
      status: {
        type: String,
        required: true,
        default: "reserved",
      },
      reservationOwner: String,
      broadcastHash: String,
      expiresAt: {
        type: Date,
      },
    },
    { timestamps: true }
  );

SponsorUtxoReservationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
SponsorUtxoReservationSchema.index({ transferId: 1, status: 1 });

export default mongoose.model<typeof SponsorUtxoReservationSchema>(
  "SponsorUtxoReservation",
  mongoose.models.SponsorUtxoReservation ? undefined : SponsorUtxoReservationSchema
);
