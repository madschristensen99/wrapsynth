export const WSXMR_DECIMALS = 100_000_000n; // 1e8
export const COLLATERAL_DECIMALS = 1_000_000_000n; // 1e9
export const XMR_DECIMALS = 1_000_000_000_000n; // 1e12 native XMR
export const XMR_TO_WSXMR_DIVISOR = 10_000n;
export const DEBT_INDEX_PRECISION = 1_000_000_000_000_000_000n;
export const BPS_DENOMINATOR = 10_000n;
export const RATIO_PRECISION = 100n;
export const MINT_LOCK_RATIO = 110n;
export const BURN_LOCK_MULTIPLIER_BPS = 13_000n;
export const DEPLOYED_COLP_COLLATERAL_HAIRCUT_BPS = 7_000n;
export const MIN_IDLE_REDEMPTION_BPS = 4_000n;
export const STATIC_LIQUIDATION_BPS = 8_000n;
export const ENDOGENOUS_MINT_RATIO = 150n;
export const ENDOGENOUS_LIQUIDATION_RATIO = 120n;
export const SWAP_FEE_NUMERATOR = 997n;
export const SWAP_FEE_DENOMINATOR = 1_000n;
export const FEE_INDEX_PRECISION = 1_000_000_000_000_000_000n;
export const ORACLE_MIN_EXTERNAL_CREDIT_BPS = 500n;
export const USER_COLP_ORACLE_CREDIT_BPS = 5_000n;
export const KICK_BOND_BPS = 200n;
export const KICK_BOND_MIN_COLLATERAL = 50_000_000n;
export const HAIRCUT_START_BPS = 10_000n;
export const HAIRCUT_FLOOR_BPS = 500n;
export const CHIP_BPS = 50n;

export function parseToken(value: string | number | bigint, decimals: bigint, field = 'token'): bigint {
  if (typeof value === 'bigint') return value;
  const s = String(value).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`${field} must be a non-negative decimal token amount, got ${s}`);
  const [whole, frac = ''] = s.split('.');
  const dec = decimals.toString().length - 1;
  if (frac.length > dec) throw new Error(`${field} has more than ${dec} decimal places: ${s}`);
  return BigInt(whole) * decimals + BigInt((frac + '0'.repeat(dec)).slice(0, dec) || '0');
}

export function formatToken(raw: bigint, decimals: bigint, precision = 8): string {
  const negative = raw < 0n;
  const x = negative ? -raw : raw;
  const whole = x / decimals;
  const frac = x % decimals;
  const dec = decimals.toString().length - 1;
  const fs = frac.toString().padStart(dec, '0').slice(0, precision).replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole.toString()}${fs ? '.' + fs : ''}`;
}

export function wsxmr(value: string | number | bigint): bigint { return parseToken(value, WSXMR_DECIMALS, 'wsXMR'); }
export function wsol(value: string | number | bigint): bigint { return parseToken(value, COLLATERAL_DECIMALS, 'WSOL'); }
export function xmr(value: string | number | bigint): bigint { return parseToken(value, XMR_DECIMALS, 'XMR'); }
export function wsxmrFloat(raw: bigint): number { return Number(raw) / Number(WSXMR_DECIMALS); }
export function wsolFloat(raw: bigint): number { return Number(raw) / Number(COLLATERAL_DECIMALS); }
export function xmrFloat(raw: bigint): number { return Number(raw) / Number(XMR_DECIMALS); }

export function parCollateral(wsxmrAmount: bigint, thresholdLamportsPerWsXmr: bigint): bigint {
  return wsxmrAmount * thresholdLamportsPerWsXmr / WSXMR_DECIMALS;
}

export function parLockFor(wsxmrAmount: bigint, threshold: bigint): bigint {
  return wsxmrAmount * threshold * MINT_LOCK_RATIO / WSXMR_DECIMALS / RATIO_PRECISION;
}

export function requiredCollateral(debt: bigint, threshold: bigint): bigint {
  return parCollateral(debt, threshold);
}

export function ceilDiv(a: bigint, b: bigint): bigint {
  if (b <= 0n) throw new Error('ceilDiv denominator must be positive');
  return (a + b - 1n) / b;
}

export function integerSqrt(value: bigint): bigint {
  if (value < 2n) return value;
  let x = value;
  let y = (value + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + value / x) / 2n;
  }
  return x;
}

export function minBigInt(...values: bigint[]): bigint {
  return values.reduce((a, b) => a < b ? a : b);
}
export function maxBigInt(...values: bigint[]): bigint {
  return values.reduce((a, b) => a > b ? a : b);
}
