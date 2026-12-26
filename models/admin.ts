import mongoose from "mongoose";

export interface IAdmin extends mongoose.Document {
  address: string;
  name: string;
  createdAt: Date;
  updatedAt: Date;
}

const AdminSchema = new mongoose.Schema<IAdmin>({
  address: {
    type: String,
    required: true,
    unique: true,
    lowercase: true,
    trim: true,
  },
  name: {
    type: String,
    default: "Admin",
  },
});

AdminSchema.set("timestamps", true);

export default mongoose.model<typeof AdminSchema>(
  "Admin",
  mongoose.models.Admin ? undefined : AdminSchema
);
