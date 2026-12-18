import mongoose from "mongoose";

const schema = new mongoose.Schema<{ _id: string; expiresAt: Date }>({
  _id: { type: String, required: true },
  expiresAt: { type: Date, required: true, expires: 0 },
});

export default mongoose.model<typeof schema>(
  "AdminAuthorizationUse",
  mongoose.models.AdminAuthorizationUse ? undefined : schema
);
