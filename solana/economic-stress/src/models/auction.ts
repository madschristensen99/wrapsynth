import { AUCTION_DURATION_SECONDS_PLACEHOLDER } from './protocolConstants.js';

export type AuctionPhase = 'none' | 'grace' | 'opening' | 'active' | 'ended' | 'settled' | 'frozen';

export interface AuctionState {
  vaultId: string;
  kicker: string;
  bond: bigint;
  kickTime: number;
  openTime: number;
  auctionEnd: number;
  offeredCollateral: bigint;
  opened: boolean;
  active: boolean;
  phase: AuctionPhase;
  settledAt?: number;
  clearingBps?: bigint;
}

export function auctionBps(now: number, openTime: number, openDelaySeconds: number, durationSeconds: number): bigint {
  if (now < openTime + openDelaySeconds) return 0n;
  const elapsed = BigInt(Math.max(0, now - openTime - openDelaySeconds));
  const duration = BigInt(Math.max(1, durationSeconds));
  if (elapsed >= duration) return 10_000n;
  return 500n + (10_000n - 500n) * elapsed / duration;
}
