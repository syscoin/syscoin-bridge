export type TransferType = "sys-to-nevm" | "nevm-to-sys";

export enum COMMON_STATUS {
  INITIALIZE = "initialize",
  FINALIZING = "finalizing",
  COMPLETED = "completed",
  ERROR = "error",
}

export type SysToEthTransferStatus =
  | COMMON_STATUS.INITIALIZE
  | SYS_TO_ETH_TRANSFER_STATUS.BURN_SYS
  | SYS_TO_ETH_TRANSFER_STATUS.CONFIRM_BURN_SYS
  | SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX
  | SYS_TO_ETH_TRANSFER_STATUS.CONFIRM_BURN_SYSX
  | SYS_TO_ETH_TRANSFER_STATUS.GENERATE_PROOFS
  | SYS_TO_ETH_TRANSFER_STATUS.SUBMIT_PROOFS
  | COMMON_STATUS.FINALIZING
  | COMMON_STATUS.COMPLETED
  | COMMON_STATUS.ERROR;

export enum SYS_TO_ETH_TRANSFER_STATUS {
  BURN_SYS = "burn-sys",
  CONFIRM_BURN_SYS = "confirm-burn-sys",
  BURN_SYSX = "burn-sysx",
  CONFIRM_BURN_SYSX = "confirm-burn-sysx",
  GENERATE_PROOFS = "generate-proofs",
  SUBMIT_PROOFS = "submit-proofs",
}

export type EthToSysTransferStatus =
  | COMMON_STATUS.INITIALIZE
  | ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS
  | ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_FREEZE_BURN_SYS
  | ETH_TO_SYS_TRANSFER_STATUS.MINT_SYSX
  | ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_MINT_SYSX
  | ETH_TO_SYS_TRANSFER_STATUS.BURN_SYSX
  | ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_BURN_SYSX
  | COMMON_STATUS.FINALIZING
  | COMMON_STATUS.COMPLETED
  | COMMON_STATUS.ERROR;

export enum ETH_TO_SYS_TRANSFER_STATUS {
  FREEZE_BURN_SYS = "freeze-burn-sys",
  CONFIRM_FREEZE_BURN_SYS = "confirm-freeze-burn-sys",
  MINT_SYSX = "mint-sysx",
  CONFIRM_MINT_SYSX = "confirm-mint-sysx",
  BURN_SYSX = "burn-sysx",
  CONFIRM_BURN_SYSX = "confirm-burn-sysx",
}

export type TransferStatus =
  | SysToEthTransferStatus
  | EthToSysTransferStatus
  | "switch";

export interface ITransferLog<T = any> {
  status: TransferStatus;
  payload: {
    message: string;
    data: T;
    previousStatus?: TransferStatus;
  };
  date: number;
}

export interface ITransfer {
  id: string;
  type: TransferType;
  status: TransferStatus;
  amount: string;
  logs: ITransferLog[];
  createdAt: number;
  updatedAt?: number;
  utxoAddress?: string;
  paymentCommitment?: string;
  /** Pali funding identifier: an HD extended public key or this transfer's P2MR payment address. */
  utxoXpub?: string;
  nevmAddress?: string;
  version: "v1" | "v2";
  agreedToTerms: boolean;
  useSysx?: boolean;
  utxoAssetType?: "sys" | "sysx";
  /** Computed response-only recovery availability; never accepted as write authority. */
  freezeRecoveryAllowed?: boolean;
  /** An authorized wallet request may have submitted this transfer's NEVM freeze. */
  freezeAttemptPending?: boolean;
  /** Private, unverified wallet submission hint. Never establishes transfer progress. */
  freezeSubmittedHash?: string;
  /** Capability of the current detail request. */
  viewOnly?: boolean;
  previousDeployment?: boolean;
  /** Computed from verified source-chain evidence. */
  historyPublic?: boolean;
  /** The backend can find an NEVM payout for this verified source burn. */
  payoutLookupAvailable?: boolean;
  /** Receipt of the server-verified NEVM payout, including a replacement relay. */
  payoutTransactionHash?: string;
  /** Read-only projection while an older return completion lacks Core ChainLock finality. */
  utxoFinalityPending?: boolean;
}
