import { BPS_DENOMINATOR, BURN_LOCK_MULTIPLIER_BPS, COLLATERAL_DECIMALS, DEPLOYED_COLP_COLLATERAL_HAIRCUT_BPS, MINT_LOCK_RATIO, parCollateral, parLockFor, RATIO_PRECISION, requiredCollateral, STATIC_LIQUIDATION_BPS, WSXMR_DECIMALS } from './units.js';

export interface VaultState {
  id: string;
  lpId: string;
  collateralAmount: bigint; // idle collateral including locks; excludes deployed collateral
  lockedCollateral: bigint;
  burnLockedCollateral: bigint;
  debt: bigint;
  pendingDebt: bigint;
  pendingBurnDebt: bigint;
  abandonedBurnDebt: bigint;
  thresholdLamportsPerWsXmr: bigint;
  maxMintWsXmr: bigint;
  mintFeeBps: bigint;
  burnRewardBps: bigint;
  activeBurnCount: number;
  pendingMintCount: number;
  deployedCollateral: bigint;
  deployedWsXmr: bigint;
  coLpShares: bigint;
  kickActive: boolean;
  frozen: boolean;
  active: boolean;
}

export function freeCollateral(v: VaultState): bigint {
  const x = v.collateralAmount - v.lockedCollateral;
  return x > 0n ? x : 0n;
}

export function staticDeployedCollateralBacking(v: VaultState): bigint {
  return v.deployedCollateral * DEPLOYED_COLP_COLLATERAL_HAIRCUT_BPS / BPS_DENOMINATOR;
}

export function totalBackingStatic(v: VaultState): bigint {
  return freeCollateral(v) + staticDeployedCollateralBacking(v);
}

export function kickBackingStatic(v: VaultState): bigint {
  const burn = v.burnLockedCollateral < v.lockedCollateral ? v.burnLockedCollateral : v.lockedCollateral;
  return freeCollateral(v) + burn + staticDeployedCollateralBacking(v);
}

export function coverageRatio(backing: bigint, debt: bigint, threshold: bigint): bigint {
  const req = requiredCollateral(debt, threshold);
  if (req === 0n) return 2n ** 63n - 1n;
  return backing * RATIO_PRECISION / req;
}

export function staticLiquidationThreshold(v: VaultState): bigint {
  return v.thresholdLamportsPerWsXmr * STATIC_LIQUIDATION_BPS / BPS_DENOMINATOR;
}

export function protocolCoverageOkStatic(v: VaultState): boolean {
  const req = requiredCollateral(v.debt, staticLiquidationThreshold(v));
  return kickBackingStatic(v) >= req;
}

export function createVault(id: string, lpId: string, floorSolPerXmr: number, overrides: Partial<VaultState> = {}): VaultState {
  const threshold = BigInt(Math.round(floorSolPerXmr * Number(COLLATERAL_DECIMALS)));
  return {
    id, lpId,
    collateralAmount: 0n,
    lockedCollateral: 0n,
    burnLockedCollateral: 0n,
    debt: 0n,
    pendingDebt: 0n,
    pendingBurnDebt: 0n,
    abandonedBurnDebt: 0n,
    thresholdLamportsPerWsXmr: threshold,
    maxMintWsXmr: 0n,
    mintFeeBps: 100n,
    burnRewardBps: 50n,
    activeBurnCount: 0,
    pendingMintCount: 0,
    deployedCollateral: 0n,
    deployedWsXmr: 0n,
    coLpShares: 0n,
    kickActive: false,
    frozen: false,
    active: true,
    ...overrides,
  };
}

export function mintCapacity(v: VaultState, backing: bigint, coverageThreshold: bigint): bigint {
  if (!v.active || backing <= 0n) return 0n;
  const headroom = backing * WSXMR_DECIMALS;
  const committed = coverageThreshold * (v.debt + v.pendingDebt);
  if (headroom <= committed) return 0n;
  const denominator = coverageThreshold * (RATIO_PRECISION + MINT_LOCK_RATIO);
  if (denominator === 0n) return 0n;
  let cap = (headroom - committed) * RATIO_PRECISION / denominator;
  if (v.maxMintWsXmr > 0n && cap > v.maxMintWsXmr) cap = v.maxMintWsXmr;
  return cap;
}

export function burnLockFor(amount: bigint, threshold: bigint, rewardBps: bigint): { par: bigint; lock: bigint; reward: bigint; total: bigint } {
  const par = parCollateral(amount, threshold);
  const lock = par * BURN_LOCK_MULTIPLIER_BPS / BPS_DENOMINATOR;
  const reward = par * rewardBps / BPS_DENOMINATOR;
  return { par, lock, reward, total: lock + reward };
}

export function proRataRedemptionPayout(amount: bigint, actualDebt: bigint, redeemableCollateral: bigint, threshold: bigint): bigint {
  if (actualDebt === 0n) return 0n;
  const proRata = amount * redeemableCollateral / actualDebt;
  const par = parCollateral(amount, threshold);
  return par < proRata ? par : proRata;
}

export { parCollateral, parLockFor, requiredCollateral };
