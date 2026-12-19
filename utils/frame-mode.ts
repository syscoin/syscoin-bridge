// Pins identify the deployed wallet profile. Only the Core and vault cutoff can authorize deposits.
export function frameDeploymentConfigured(): boolean {
  return Boolean(process.env.NEVM_FRAME_GENESIS_HASH);
}

export type FramePins = { chainId: number; genesisHash: string; vault: string; relay: string };

export function parseFramePins(value: unknown): FramePins {
  const p = value as Partial<FramePins> | null;
  const address = (a: unknown): a is string => typeof a === "string" && /^0x(?!0{40}$)[a-f0-9]{40}$/i.test(a);
  if (!p || (p.chainId !== 57 && p.chainId !== 5700) ||
      typeof p.genesisHash !== "string" || !/^0x(?!0{64}$)[0-9a-f]{64}$/i.test(p.genesisHash) ||
      !address(p.vault) || !address(p.relay) || p.vault.toLowerCase() === p.relay.toLowerCase()) {
    throw new Error("Incomplete NEVM Frame bridge configuration.");
  }
  return { chainId: p.chainId, genesisHash: p.genesisHash.toLowerCase(),
    vault: p.vault.toLowerCase(), relay: p.relay.toLowerCase() };
}

export const sameFramePins = (left?: FramePins, right?: FramePins) =>
  left === undefined || right === undefined ? left === right :
    JSON.stringify(parseFramePins(left)) === JSON.stringify(parseFramePins(right));

export function configuredFramePins(): FramePins | undefined {
  if (!frameDeploymentConfigured()) return undefined;
  const network = process.env.IS_TESTNET;
  const chainId = Number(process.env.CHAIN_ID);
  if ((network !== "true" && network !== "false") || chainId !== (network === "true" ? 5700 : 57) ||
      process.env.SYS5_ENABLED === "false" ||
      process.env.PALI_V2_NEVM_ENABLED === "false" || !process.env.NEVM_RPC_URL) {
    throw new Error("The selected bridge network cannot use NEVM Frames.");
  }
  return parseFramePins({ chainId, genesisHash: process.env.NEVM_FRAME_GENESIS_HASH,
    vault: process.env.ERC20_MANAGER_CONTRACT_ADDRESS, relay: process.env.RELAY_CONTRACT_ADDRESS });
}

export function getFramePins(constants?: import("@contexts/useConstants").Constants): FramePins | undefined {
  if (!constants?.frameDepositsOnly) return undefined;
  return parseFramePins({ chainId: Number(constants.chain_id), genesisHash: constants.frameGenesisHash,
    relay: constants.contracts.relayContract.address, vault: constants.contracts.ecr20ManagerContract.address });
}
