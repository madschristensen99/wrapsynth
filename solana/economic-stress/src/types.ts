export type ProtocolProfileName = 'beta-static' | 'oracle-active' | 'hypothetical';
export type ExecutionMode = 'simulate' | 'localnet' | 'devnet';

export interface ShockSpec {
  asset: 'sol' | 'xmr';
  /** fractional signed change: -0.5 means a 50% decline */
  change: number;
  startTimeSeconds: number;
  durationSeconds: number;
}

export interface MarketConfig {
  initialSolUsd: number;
  initialXmrUsd: number;
  solAnnualizedVolatility: number;
  xmrAnnualizedVolatility: number;
  returnCorrelation: number;
  heavyTailed?: boolean;
  jumpIntensityPerYear?: number;
  jumpMean?: number;
  jumpStddev?: number;
  volatilityClustering?: boolean;
  correlationRegimeStddev?: number;
  shocks?: ShockSpec[];
}

export interface ProtocolConfig {
  oracleEnabled: boolean;
  collateralFloorSolPerXmr: number;
  globalDebtCapWsXmr: string;
  vaultDebtCapWsXmr: string;
  twapWindowsSeconds?: number[];
  minLiquidityShares?: string;
  minDepthValueSol?: string;
  externalCreditBps?: number;
  hypothetical?: boolean;
  label?: string;
}

export interface LiquidityProviderConfig {
  count: number;
  initialDebtWsXmr: string;
  initialIdleCollateralSol: string;
  initialCollateralSol?: string;
  initialXmrInventory: string;
  mintFeeBps: number;
  burnRewardBps: number;
  availability?: 'cooperative' | 'passive' | 'temporarily-unavailable' | 'permanently-unavailable' | 'capital-constrained';
  unavailableFromSeconds?: number;
  unavailableUntilSeconds?: number;
  reactionSeconds?: number;
  operatingCostUsdPerDay?: number;
  capitalOpportunityCostAnnual?: number;
  maxCollateralTopUpSol?: string;
  coLpFraction?: number;
}

export interface KeeperConfig {
  enabled: boolean;
  reactionSeconds: number;
  initialWsol: string;
  initialWsXmr: string;
  automaticReplenishment: boolean;
  maxTradeFractionOfPool?: number;
  minProfitBps?: number;
  outageFromSeconds?: number;
  outageUntilSeconds?: number;
  replenishmentDelaySeconds?: number;
}

export interface ExternalLiquidityConfig {
  wsol: string;
  wsxmr: string;
  enabled: boolean;
  providerCapitalWsol?: string;
  providerCapitalWsXmr?: string;
}

export interface UserConfig {
  holderCount: number;
  initialWsXmr: string;
  initialWsol: string;
  initialXmr: string;
  dailyMintVolumeWsXmr: string;
  dailyBurnVolumeWsXmr: string;
  dailyTradeVolumeWsXmr: string;
  confidenceSensitive: boolean;
}

export interface RiskConfig {
  maximumAcceptedLossUsd: number;
  maximumAcceptedDepegBps: number;
  maximumDepegDurationMinutes: number;
}

export interface StressConfig {
  profile: ProtocolProfileName;
  seed: number;
  durationDays: number;
  priceObservationSeconds: number;
  market: MarketConfig;
  protocol: ProtocolConfig;
  liquidityProvider: LiquidityProviderConfig;
  keeper: KeeperConfig;
  externalLiquidity: ExternalLiquidityConfig;
  users: UserConfig;
  internalLiquidity?: {
    wsxmr: string;
    collateralSol: string;
    userSource?: string;
  };
  liquidator?: {
    initialWsol: string;
    initialWsXmr: string;
    minProfitBps: number;
    reactionSeconds: number;
    maxVaultDebtWsXmr: string;
  };
  risk: RiskConfig;
  scenario?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

export interface ScenarioDefinition {
  id: string;
  title: string;
  description: string;
  profiles: ProtocolProfileName[];
  defaultDurationDays: number;
  parameters: Record<string, unknown>;
  apply: (config: StressConfig) => StressConfig;
}

export interface InvariantViolation {
  timeSeconds: number;
  code: string;
  message: string;
  severity: 'accounting' | 'model' | 'economic';
}

export interface TimeSeriesPoint {
  t: number;
  solUsd: number;
  xmrUsd: number;
  referenceSolPerXmr: number;
  internalSpotSolPerXmr: number;
  externalSpotSolPerXmr: number;
  oracleSolPerXmr: number;
  protocolCoverage: number;
  economicCoverage: number;
  realizableCoverage: number;
  supplyWsXmr: number;
  debtWsXmr: number;
  idleCollateralSol: number;
  lockedCollateralSol: number;
  deployedCollateralSol: number;
  redemptionBacklogWsXmr: number;
  unmetRedemptionDemandWsXmr: number;
  keeperWsol: number;
  keeperWsXmr: number;
  internalDepegBps: number;
  externalDepegBps: number;
  activeAuctions: number;
  realizedLossUsd: number;
  unrealizedShortfallUsd: number;
}

export interface SimulationResult {
  runId: string;
  scenarioId: string;
  profile: ProtocolProfileName;
  seed: number;
  startedAt: string;
  completedAt: string;
  durationSeconds: number;
  config: StressConfig;
  assumptions: Record<string, unknown>;
  manifest: Record<string, unknown>;
  summary: Record<string, unknown>;
  timeseries: TimeSeriesPoint[];
  invariantViolations: InvariantViolation[];
  events: Array<Record<string, unknown>>;
  actors: Record<string, unknown>;
  accounting: Record<string, unknown>;
  worstPath?: unknown;
}
