import type mongoose from "mongoose";

// MongoDB supports the numeric family in $type, but the driver types list only individual BSON types.
export const mongoNumberType = "number" as mongoose.mongo.BSONTypeAlias;
