import assert from 'node:assert/strict';
import test from 'node:test';
import { assessOracle, burnWindow, capitalPlan, economicHealth } from '../src/economicHealth.js';
import { quote } from '../src/raydiumCpmm.js';

const pool = {
  oracleEnabled: 1, createdAt: 1000, lastUpdate: 1000, bucketWidth: 10,
  buckets: Array.from({ length: 32 }, () => ({})), twapWindows: [20, 60, 120],
  collateralReserve: 6_000_000_000n, wsxmrReserve: 100_000_000n,
  totalShares: 10019n, externalColpCredit: 500n, minLiquidity: 9000n,
  minDepthValue: 12_000_000_000n, bootstrapDebtCap: 500_000_000n,
  bootstrapVaultDebtCap: 100_000_000n, pendingMintDebt: 1_000_000n,
};

test('first issuer full burn accounts for reward, reservations, dust and liquidation mode', () => {
  const v = { active: true, activeBurnCount: 0, collateralAmount: 18_000_000_000n,
    burnRewardBps: 50, minBurnAmount: 10_000_000n };
  const capacity = (patch, debt = 100_000_000n) => burnWindow({ ...v, ...patch }, debt, 15_000_000_000n);
  const partial = capacity({});
  assert.equal(partial.fullLock, 19_575_000_000n);
  assert.equal(partial.idleShortfall, 1_575_000_000n);
  assert.equal(partial.maxInteractive, 91_954_022n);
  assert.equal(capacity({ collateralAmount: partial.fullLock }).maxInteractive, 100_000_000n);
  assert.equal(capacity({ pendingBurnDebt: 5_000_000n, abandonedBurnDebt: 5_000_000n }).maxInteractive, 90_000_000n);
  assert.equal(capacity({}, 9_999_999n).maxInteractive, 0n);
  assert.equal(capacity({ activeBurnCount: 50 }).maxInteractive, 0n);
  assert.equal(capacity({ kickActive: true }).maxInteractive, 0n);
  assert.equal(capacity({ frozen: true }).parExitOnly, true);
});

test('accrues partial buckets without double-discounting and floors the required credit like Rust', () => {
  const { risk, liquidationThreshold } = assessOracle(pool, 1125);
  assert.equal(risk.shortTwap, '6000000000');
  assert.equal(risk.longTwap, risk.shortTwap);
  assert.equal(risk.active, true);
  assert.equal(liquidationThreshold, 7_200_000_000n);
  assert.equal(pool.lastUpdate, 1000);
  assert.equal(assessOracle(pool, 1119).risk.active, false);
  assert.deepEqual(assessOracle({ ...pool, oracleEnabled: 0 }, 1125).risk.reasons, ['governance_disabled']);
  assert.deepEqual(assessOracle({ ...pool, minDepthValue: pool.minDepthValue + 1n }, 1125).risk.reasons, ['insufficient_depth']);
  assert.deepEqual(assessOracle({ ...pool, minLiquidity: 10020n }, 1125).risk.reasons, ['insufficient_liquidity']);
});

test('external participation estimate accounts for dilution and proportional deposit rounding', () => {
  const { risk } = assessOracle({ ...pool, externalColpCredit: 0n }, 1125);
  assert.deepEqual(risk.reasons, ['external_credit_shortfall']);
  const minted = BigInt(risk.userWs) * pool.totalShares / pool.wsxmrReserve;
  assert.ok(minted / 2n >= (pool.totalShares + minted) / 20n);
  assert.ok(BigInt(risk.matchingCollateral) * pool.wsxmrReserve >= BigInt(risk.userWs) * pool.collateralReserve);
});

test('cap headroom includes pending debt but kick coverage uses indexed debt and eligible burn lock only', () => {
  const global = { globalDebtIndex: 2n * 10n ** 18n, globalTotalDebt: 80_000_000n, vaultCount: 1 };
  const row = { publicKey: { toBase58: () => 'vault' }, account: {
    normalizedDebt: 40_000_000n, pendingDebt: 1_000_000n, collateralAmount: 10_000_000_000n,
    lockedCollateral: 2_000_000_000n, burnLockedCollateral: 500_000_000n, deployedCollateral: 1_000_000_000n,
    thresholdLamportsPerWsxmr: 15_000_000_000n, activeBurnCount: 1,
  } };
  const h = economicHealth(global, { ...pool, oracleEnabled: 0 }, [row], 1125);
  assert.equal(h.capHeadroom, 419_000_000n);
  assert.equal(h.vaults[0].capHeadroom, 19_000_000n);
  assert.equal(h.vaults[0].backing, 9_200_000_000n);
  assert.equal(h.vaults[0].kickBuffer, -400_000_000n);
  assert.ok(h.alerts.includes('below_liquidation_threshold'));
  assert.equal(economicHealth(global, pool, [row], 1125).vaults[0].threshold, 7_200_000_000n);
});

test('CPMM planning bound agrees with the executable quote near the beta capacity limit', () => {
  const plan = capitalPlan(500_000_000n, 100_000_000n, 6_000_000_000n);
  assert.equal(plan.fitsSupply, false);
  assert.equal(plan.singleMintBond, 16_500_000_000n);
  const market = { sol: { reserve: 30_000_000_000n, balance: 30_000_000_000n },
    ws: { reserve: plan.globalCap }, fee: plan.feePpm };
  assert.throws(() => quote(market, true, true, plan.maxFillFromEntireSupply + 1n), /impact/);
  assert.ok(quote(market, true, true, plan.maxFillFromEntireSupply - 100n).maxIn > 0n);
  assert.equal(capitalPlan(500n, 100n, 6_000_000_000n, 2500n, 25n, 40n).minExternalWsForFullBid, null);
});
