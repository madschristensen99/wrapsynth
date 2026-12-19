import {
  accruePoolLocal, kickBacking, sampleWindowTwap, spotPriceRaw, staticLiquidationThreshold, toBig,
} from '../../client/marketMath.js';
import { ceilDiv } from './raydiumCpmm.js';

const UNIT = 100_000_000n;
const BPS = 10_000n;
const min = (a, b) => a < b ? a : b;
const max = (a, b) => a > b ? a : b;
const ratio = (n, d) => d ? Number(n * BPS / d) : null;
const positive = n => max(n, 0n);

// Mirror utils/market.rs::endogenous_risk, including governance and the
// denominator change when user-supplied liquidity adds new shares.
export function assessOracle(raw, now) {
  if (now < Number(raw.lastUpdate) || raw.twapWindows.length !== 3) throw new Error('Invalid market clock/windows');
  const pool = accruePoolLocal(raw, now);
  const windows = pool.twapWindows.map(Number);
  const samples = windows.map(w => sampleWindowTwap(pool, w, now));
  const prices = samples.map(([p]) => p);
  const shares = toBig(pool.totalShares);
  const liquidity = samples.map(([, l]) => l).reduce(min, shares);
  const minLiquidity = max(1000n, toBig(pool.minLiquidity));
  const collateral = toBig(pool.collateralReserve), ws = toBig(pool.wsxmrReserve);
  const depth = collateral + ws * prices.reduce(min) / UNIT;
  const credit = toBig(pool.externalColpCredit);
  const required = shares * 500n / BPS;
  const reasons = [];
  if (!toBig(pool.oracleEnabled)) reasons.push('governance_disabled');
  if (samples.some(([p, l]) => !p || !l)) reasons.push('incomplete_history');
  if (liquidity < minLiquidity) reasons.push('insufficient_liquidity');
  if (credit < required) reasons.push('external_credit_shortfall');
  if (depth < toBig(pool.minDepthValue)) reasons.push('insufficient_depth');
  const spot = spotPriceRaw(pool);
  // Conservative single-position sizing: use an even number of new shares
  // so the 50% credit is exact. Round each leg up at the current pool ratio.
  const added = credit < required ? 2n * ceilDiv(shares * 500n - credit * BPS, 9000n) : 0n;
  const userWs = shares ? ceilDiv(added * ws, shares) : 0n;
  const risk = {
    active: !reasons.length, reasons, windows, enabled: !!toBig(pool.oracleEnabled),
    enableAfter: Number(pool.oracleEnableAfter || 0), spot: String(spot),
    shortTwap: String(prices[0]), mediumTwap: String(prices[1]), longTwap: String(prices[2]),
    harmonicLiquidity: String(liquidity), minLiquidity: String(minLiquidity),
    depth: String(depth), minDepth: String(pool.minDepthValue),
    spotShortDeviationBps: ratio(max(spot, prices[0]) - min(spot, prices[0]), prices[0]),
    externalCreditBpsOfShares: ratio(credit, shares), requiredCredit: String(required),
    creditShortfall: String(positive(required - credit)), additionalUserShares: String(added),
    userWs: String(userWs), matchingCollateral: String(ws ? ceilDiv(userWs * collateral, ws) : 0n),
  };
  return { pool, risk, maxPrice: prices.reduce(max), liquidationThreshold: max(1n, prices.reduce(min) * 120n / 100n),
    mintThreshold: max(15_000_000_000n, ceilDiv(prices.reduce(max) * 150n, 100n)) };
}

// Optimistic CPMM capacity before integer rounding. Includes the pool fee
// and the max-input slippage buffer used by quote(..., true, true, ...).
export function capitalPlan(globalCap, vaultCap, reference, fee = 2500n, slippage = 25n, impact = 150n) {
  if (reference <= 0n || vaultCap <= 0n || globalCap <= 0n) throw new Error('Missing price or positive caps');
  const par = ceilDiv(vaultCap * 15_000_000_000n, UNIT);
  const internalWs = ceilDiv(par * UNIT, reference);
  const denom = (1_000_000n - fee) * (BPS + impact);
  const room = denom - 1_000_000n * (BPS + slippage);
  const externalWs = room > 0n ? ceilDiv(vaultCap * denom, room) : null;
  // Runbook target: 50% of total two-sided depth, in each asset separately.
  const remaining = positive(globalCap - 2n * internalWs);
  const maxFill = room > 0n ? globalCap * room / denom : 0n;
  return {
    globalCap, vaultCap, par, singleMintBond: ceilDiv(par * 110n, 100n),
    targetInternalDepth: par * 2n, internalWs, internalSol: par,
    keeperWs: internalWs, keeperSol: par,
    feePpm: fee, slippageBps: slippage, impactBps: impact,
    minExternalWsForFullBid: externalWs,
    minExternalSolForFullBid: externalWs && ceilDiv(externalWs * reference, UNIT),
    maxFillFromEntireSupply: maxFill, minPreheldIgnoringOtherUses: positive(vaultCap - maxFill),
    unallocatedAfterInternalAndKeeper: remaining,
    fitsSupply: externalWs !== null && externalWs <= remaining,
  };
}

// request_burn reserves the multiplier and reward separately, each floored.
// This is a single request, not a claim that an LP has XMR to pay it.
export function burnWindow(v, debt, threshold) {
  const reserved = toBig(v.pendingBurnDebt) + toBig(v.abandonedBurnDebt);
  const availableDebt = positive(debt - reserved);
  // request_burn also requires 1/MAX_BURN_REQUESTS_PER_VAULT of the vault debt.
  const minimum = max(max(1_000_000n, toBig(v.minBurnAmount)), debt / 50n);
  const idle = positive(toBig(v.collateralAmount) - toBig(v.lockedCollateral));
  const mintReserve = toBig(v.pendingDebt) * threshold / UNIT;
  const lock = amount => {
    const par = amount * threshold / UNIT;
    return par * 13_000n / BPS + par * toBig(v.burnRewardBps) / BPS;
  };
  let lo = 0n, hi = availableDebt;
  while (lo < hi) {
    const mid = (lo + hi + 1n) / 2n;
    if (lock(mid) + mintReserve <= idle) lo = mid;
    else hi = mid - 1n;
  }
  const open = v.active && !v.frozen && !v.kickActive && Number(v.activeBurnCount) < 50;
  return {
    availableDebt, minimum, maxInteractive: open && lo >= minimum ? lo : 0n,
    fullLock: lock(availableDebt), idleShortfall: positive(lock(availableDebt) + mintReserve - idle),
    parExitOnly: !!(v.kickActive || v.frozen),
  };
}

export function economicHealth(global, raw, rows, now, reference = null) {
  const { risk, pool, liquidationThreshold, mintThreshold } = assessOracle(raw, now);
  const globalCap = toBig(pool.bootstrapDebtCap), vaultCap = toBig(pool.bootstrapVaultDebtCap);
  const exposure = toBig(global.globalTotalDebt) + toBig(pool.pendingMintDebt);
  const vaults = rows.map(({ publicKey, account: v }) => {
    const debt = toBig(v.normalizedDebt) * toBig(global.globalDebtIndex) / (10n ** 18n);
    const pending = toBig(v.pendingDebt);
    const declared = toBig(v.thresholdLamportsPerWsxmr);
    const threshold = risk.active ? liquidationThreshold : staticLiquidationThreshold(declared);
    const backing = kickBacking(pool, v, now, risk.active);
    const required = debt * threshold / UNIT;
    const coverage = risk.active ? max(declared, mintThreshold) : declared;
    const mintPar = (debt + pending) * coverage / UNIT;
    return {
      burn: burnWindow(v, debt, coverage),
      vault: publicKey.toBase58(), debt, pending, backing, required, kickBuffer: backing - required,
      threshold, kickCoverageBps: ratio(backing, required), parBuffer: backing - mintPar,
      referenceCoverageBps: reference ? ratio(backing * UNIT, debt * reference) : null,
      capHeadroom: positive(vaultCap - debt - pending),
      shareRoom: positive(toBig(pool.minLiquidity) * 9n / 10n - toBig(v.coLpShares)),
      activeBurnCount: Number(v.activeBurnCount), kickActive: !!v.kickActive, frozen: !!v.frozen,
    };
  });
  const alerts = [...risk.reasons];
  if (exposure >= globalCap || !vaultCap) alerts.push('global_cap_or_minting_disabled');
  if (vaults.some(v => v.debt + v.pending > vaultCap)) alerts.push('vault_above_cap');
  if (vaults.some(v => v.kickBuffer < 0n)) alerts.push('below_liquidation_threshold');
  if (vaults.some(v => v.kickActive || v.frozen)) alerts.push('kick_or_freeze');
  if (vaults.some(({ burn }) => !burn.parExitOnly && burn.availableDebt > burn.maxInteractive)) {
    alerts.push('full_interactive_exit_unavailable');
  }
  if (toBig(global.globalBadDebt)) alerts.push('bad_debt');
  if (vaults.length !== Number(global.vaultCount)) alerts.push('vault_count_mismatch');
  if (vaults.reduce((sum, v) => sum + v.debt, 0n) !== toBig(global.globalTotalDebt)) alerts.push('debt_mismatch');
  if (vaults.reduce((sum, v) => sum + v.pending, 0n) !== toBig(pool.pendingMintDebt)) alerts.push('pending_mint_mismatch');
  const spot = BigInt(risk.spot);
  const divergenceBps = reference ? ratio(max(spot, reference) - min(spot, reference), reference) : null;
  if (divergenceBps > 200) alerts.push('reference_divergence_over_200bps');
  return { risk, globalCap, vaultCap, exposure, capHeadroom: positive(globalCap - exposure),
    badDebt: toBig(global.globalBadDebt), pendingBurnDebt: toBig(global.globalPendingBurnDebt),
    pendingMintDebt: toBig(pool.pendingMintDebt), vaults, divergenceBps, alerts };
}
