import { stripTrailingSlashes } from "./url";

const LEGACY_MAINNET_BLOCKBOOK_URL = "https://blockbook.syscoin.org";

export const MAINNET_BLOCKBOOK_URL = "https://explorer-blockbook.syscoin.org";

export const resolveUtxoBlockbookUrl = (url?: string) => {
  if (!url) {
    return url;
  }

  const normalizedUrl = stripTrailingSlashes(url);
  if (normalizedUrl === LEGACY_MAINNET_BLOCKBOOK_URL) {
    return MAINNET_BLOCKBOOK_URL;
  }

  return normalizedUrl;
};

export const firstConfiguredUtxoBlockbookUrl = (
  ...urls: Array<string | undefined>
) => {
  for (const url of urls) {
    const resolvedUrl = resolveUtxoBlockbookUrl(url);
    if (resolvedUrl) {
      return resolvedUrl;
    }
  }

  return undefined;
};

export const getUtxoBlockbookUrl = () =>
  firstConfiguredUtxoBlockbookUrl(
    process.env.UTXO_RPC_URL, process.env.UTXO_EXPLORER, process.env.NEXT_PUBLIC_BLOCKBOOK_API_URL
  ) ?? MAINNET_BLOCKBOOK_URL;
