export type BurnRequestStatus = 'requested' | 'proposed' | 'completed' | 'cancelled' | 'slashed' | 'rejected';

export interface RedemptionRequest {
  id: number;
  vaultId: string;
  user: string;
  amount: bigint;
  requestedAt: number;
  proposeAt?: number;
  resolveAt: number;
  status: BurnRequestStatus;
  lockedCollateral: bigint;
  rewardCollateral: bigint;
  parCollateral: bigint;
  reason?: string;
}

export interface RedemptionMetrics {
  requested: bigint;
  accepted: bigint;
  rejected: bigint;
  completedXmr: bigint;
  collateralCompensated: bigint;
  cancelledReturned: bigint;
  unresolved: bigint;
}
