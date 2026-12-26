import { useConstants } from "@contexts/useConstants";
import { isAddress as isValidEthereumAddress } from "ethers/address";
import Web3 from "utils/web3";

import { useQuery } from "react-query";
import { buildApiUrl } from "./api-base-url";

interface TokenAsset {
  assetGuid: string;
  name: string;
  symbol: string;
  balance: string;
  decimals: number;
}

interface BalanceResp {
  balance: string;
  tokensAsset: TokenAsset[];
}

type Options = {
  address?: string;
  assetGuid?: string;
  retry?: boolean;
};

const normalizeBaseUnits = (value: string): string => {
  const baseUnits = BigInt(value);
  if (baseUnits < BigInt(0)) {
    throw new Error("Balance cannot be negative");
  }

  return baseUnits.toString();
};

export const fetchUtxoBalanceBaseUnits = async (
  account: string,
  address?: string,
  assetGuid?: string
): Promise<string> => {
  if (!account || isValidEthereumAddress(account)) return "0";

  const details = assetGuid && address ? "tokenBalances" : "basic";
  const url = buildApiUrl(
    `/api/utxo/xpub/${encodeURIComponent(account)}?details=${details}`
  );
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  let result: BalanceResp;
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error("Unable to load UTXO balance");
    result = await response.json();
    if (!result || typeof result.balance !== "string" || !/^\d+$/.test(result.balance)) {
      throw new Error("Invalid UTXO balance response");
    }
  } finally {
    clearTimeout(timeout);
  }
  if (assetGuid && address) {
    if (!result.tokensAsset) return "0";

    return result.tokensAsset
      .reduce(
        (total, asset) =>
          asset.assetGuid === assetGuid
            ? total + BigInt(asset.balance)
            : total,
        BigInt(0)
      )
      .toString();
  }

  return normalizeBaseUnits(result.balance);
};

export const useUtxoBalance = (
  account: string,
  options: Options = {}
) => {
  const { address, assetGuid, retry } = options;
  const { data: constants } = useConstants();
  return useQuery(
    ["utxo", "balance", account, address, assetGuid],
    () => fetchUtxoBalanceBaseUnits(account, address, assetGuid),
    {
      retry: retry === false ? false : 2,
      enabled: Boolean(constants),
      select: (balance: string) => Number(balance) / Math.pow(10, 8),
    }
  );
};

export const useUtxoBalanceBaseUnits = (
  account: string,
  options: Options = {}
) => {
  const { address, assetGuid, retry } = options;
  const { data: constants } = useConstants();
  return useQuery(
    ["utxo", "balance", account, address, assetGuid],
    () => fetchUtxoBalanceBaseUnits(account, address, assetGuid),
    {
      retry: retry === false ? false : 2,
      enabled: Boolean(constants),
    }
  );
};

const fetchNevmBalanceBaseUnits = async (
  address: string,
  rpcUrl: string,
  explorerUrl: string
): Promise<string> => {
  const web3 = new Web3(rpcUrl);
  const balance = await web3.eth.getBalance(address).catch(() => undefined);
  const valid = (value: unknown): value is string =>
    typeof value === "string" && /^(?:[0-9]+|0x[0-9a-f]+)$/i.test(value);
  if (valid(balance)) return normalizeBaseUnits(balance);

  const url = `${explorerUrl}/api?module=account&action=eth_get_balance&address=${encodeURIComponent(address)}&tag=latest`;
  const response = await fetch(url);
  if (!response.ok) throw new Error("NEVM balance unavailable");
  const body = await response.json();
  if (body?.error != null || (body?.status !== undefined && body.status !== "1" && body.status !== 1) ||
      !valid(body?.result)) {
    throw new Error("Invalid NEVM balance response");
  }
  return normalizeBaseUnits(body.result);
};

export const useNevmBalance = (address?: string) => {
  const { constants } = useConstants();
  return useQuery(
    ["nevm-rpc", "balance", constants?.rpc.nevm, address],
    async () => {
      if (!address) return "0";

      // Balance display is read-only and must not wake or switch the injected
      // wallet when Pali is operating in UTXO mode.
      return fetchNevmBalanceBaseUnits(
        address,
        constants!.rpc.nevm,
        constants!.explorer.nevm
      );
    },
    {
      enabled: Boolean(constants?.rpc.nevm),
      select: (balance: string) => Number(balance) / Math.pow(10, 18),
    }
  );
};

export const useNevmBalanceBaseUnits = (address?: string) => {
  const { constants } = useConstants();
  return useQuery(
    ["nevm-rpc", "balance", constants?.rpc.nevm, address],
    async () => {
      if (!address) return "0";

      return fetchNevmBalanceBaseUnits(
        address,
        constants!.rpc.nevm,
        constants!.explorer.nevm
      );
    },
    {
      enabled: Boolean(constants?.rpc.nevm),
    }
  );
};
