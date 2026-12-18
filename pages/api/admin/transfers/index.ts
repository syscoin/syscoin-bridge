import { NextApiHandler } from "next";
import adminSessionGuard from "utils/api/admin-session-guard";
import dbConnect from "lib/mongodb";
import TransferModel from "models/transfer";
import { FilterQuery } from "mongoose";
import { ITransfer } from "@contexts/Transfer/types";
import { COMMON_STATUS } from "@contexts/Transfer/types";
import { pendingReturnFinality } from "utils/core-chainlock";

const PAGE_SIZE = 10;

const AdminTransfersHandler: NextApiHandler = adminSessionGuard(
  async (req, res) => {
    if (req.method !== "GET") {
      return res.status(405).json({ message: "Method not allowed" });
    }

    await dbConnect();

    const { id, page } = req.query;
    const filters: FilterQuery<ITransfer> = {};

    if (typeof id === "string" && id.trim().length > 0) {
      filters.id = id;
    }

    const currentPage = Number(page) || 0;

    const transfers = await TransferModel.find(filters)
      .sort({ createdAt: -1 })
      .skip(currentPage * PAGE_SIZE)
      .limit(PAGE_SIZE)
      .lean();

    const total = await TransferModel.countDocuments();
    const pending = await pendingReturnFinality(transfers);

    return res.status(200).json({
      transfers: transfers.map((transfer, index) => pending[index]
        ? { ...transfer, status: COMMON_STATUS.FINALIZING, utxoFinalityPending: true }
        : transfer),
      total,
      pageSize: PAGE_SIZE,
      user: { address: req.session.user!.address, name: req.session.user!.name },
    });
  }
);

export default AdminTransfersHandler;
