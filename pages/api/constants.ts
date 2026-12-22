import { configuredFramePins } from "utils/frame-mode";
import { NextApiRequest, NextApiResponse } from "next";
import { ERC20_MANAGER_CONTRACT_ADDRESS } from "@constants";
import { applyApiCors } from "utils/api/cors";
import {
  isSyscoinTestnetHost,
  resolveSyscoinIsTestnet,
} from "utils/network-config";
import { firstConfiguredUtxoBlockbookUrl } from "utils/syscoin-urls";
import { stripTrailingSlashes } from "utils/url";

function handler(req: NextApiRequest, res: NextApiResponse) {
  if (
    applyApiCors(req, res, {
      allowMethods: ["GET", "OPTIONS"],
      allowWildcardOrigin: true,
    })
  ) {
    return;
  }

  if (req.method !== "GET") {
    return res.status(405).json({ message: "Method not allowed" });
  }

  const chainId = process.env.CHAIN_ID || process.env.NEXT_PUBLIC_CHAIN_ID;
  const configuredIsTestnet =
    process.env.IS_TESTNET ?? process.env.NEXT_PUBLIC_IS_TESTNET;
  const isTestnet = resolveSyscoinIsTestnet({
    chain_id: chainId,
    isTestnet:
      configuredIsTestnet === "true" ||
      (configuredIsTestnet === undefined &&
        isSyscoinTestnetHost(req.headers.host)),
  });

  // A WalletConnect project ID is public; never put relay secrets here.
  const projectId = process.env.BRIDGE_WALLETCONNECT_PROJECT_ID;
  const walletconnectProjectId = /^[0-9a-f]{32}$/i.test(projectId ?? "") ? projectId : undefined;

  const frame = configuredFramePins();
  res.setHeader("Cache-Control", "private, no-store");
  return res.status(200).json({
    ...(frame && { frameDepositsOnly: true, frameGenesisHash: frame.genesisHash }),
    contracts: {
      relayContract: { address: process.env.RELAY_CONTRACT_ADDRESS },
      ecr20ManagerContract: {
        address: ERC20_MANAGER_CONTRACT_ADDRESS,
      },
    },
    rpc: {
      nevm: process.env.NEVM_RPC_URL,
      utxo: firstConfiguredUtxoBlockbookUrl(
        process.env.UTXO_RPC_URL,
        process.env.UTXO_EXPLORER,
        process.env.NEXT_PUBLIC_BLOCKBOOK_API_URL
      ),
    },
    explorer: {
      nevm: process.env.NEVM_EXPLORER
        ? stripTrailingSlashes(process.env.NEVM_EXPLORER)
        : undefined,
      utxo: firstConfiguredUtxoBlockbookUrl(
        process.env.UTXO_EXPLORER,
        process.env.UTXO_RPC_URL,
        process.env.NEXT_PUBLIC_BLOCKBOOK_API_URL
      ),
    },
    apiUrl: {
      nevm: process.env.NEVM_API_URL || "",  // Only EVM networks use API URLs
      // No UTXO API URL - UTXO networks don't need separate API URLs
    },
    isTestnet,
    chain_id: chainId,
    walletconnectProjectId,
  });
}

export default handler;
