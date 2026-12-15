/** Collateral valuation helpers kept separate from token accounting. */
export function collateralValueUsd(wsolRaw: bigint, solUsd: number): number {
  return Number(wsolRaw) / 1e9 * solUsd;
}
export function wsxmrValueUsd(wsxmrRaw: bigint, xmrUsd: number): number {
  return Number(wsxmrRaw) / 1e8 * xmrUsd;
}
export function debtValueInCollateralRaw(debtWsXmrRaw: bigint, referenceSolPerXmr: number): number {
  return Number(debtWsXmrRaw) / 1e8 * referenceSolPerXmr * 1e9;
}
