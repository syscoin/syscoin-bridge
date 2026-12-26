import mongoose from "mongoose";

const schema = new mongoose.Schema({
  _id: { type: String, required: true },
  count: { type: Number, required: true },
  expiresAt: { type: Date, required: true },
});
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model<typeof schema>(
  "TransferCreateQuota",
  mongoose.models.TransferCreateQuota ? undefined : schema
);
