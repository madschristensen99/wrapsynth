import { Ledger } from '../engine/accounting.js';
import { InvariantViolation, StressConfig } from '../types.js';
import { ConstantProductMarket, ExternalMarket } from './market.js';
import { EndogenousOracle, OracleRiskSnapshot } from './oracle.js';
import { LiquidityProviderAgent } from './liquidityProvider.js';
import { KeeperAgent } from './keeper.js';
import { LiquidatorAgent } from './liquidator.js';
import { RedemptionRequest } from './redemption.js';
import { AuctionState, auctionBps } from './auction.js';
import { AUCTION_DURATION_SECONDS_PLACEHOLDER, AUCTION_OPEN_DELAY_SECONDS, CHIP_BPS, DEFAULT_BURN_TIMEOUT_SECONDS, DEFAULT_MINT_TIMEOUT_SECONDS, KICK_GRACE_SECONDS } from './protocolConstants.js';
import { burnLockFor, createVault, freeCollateral, kickBackingStatic, mintCapacity, parLockFor, proRataRedemptionPayout, requiredCollateral, staticLiquidationThreshold, totalBackingStatic, VaultState } from './vault.js';
import { BPS_DENOMINATOR, COLLATERAL_DECIMALS, KICK_BOND_BPS, KICK_BOND_MIN_COLLATERAL, STATIC_LIQUIDATION_BPS, WSXMR_DECIMALS, integerSqrt, wsol, wsolFloat, wsxmr, wsxmrFloat, xmr, XMR_TO_WSXMR_DIVISOR } from './units.js';

interface MintRequestModel {
  id: number;
  user: string;
  vaultId: string;
  amount: bigint;
  fee: bigint;
  bond: bigint;
  requestedAt: number;
  executeAt: number;
  timeoutAt: number;
  status: 'pending' | 'completed' | 'cancelled';
}

export interface ValuationSnapshot {
  protocolCollateralRaw: bigint;
  realizableCollateralRaw: bigint;
  debtRaw: bigint;
  supplyRaw: bigint;
  economicDebtCollateralValue: number;
  protocolCoverage: number;
  economicCoverage: number;
  realizableCoverage: number;
  economicShortfallCollateral: number;
}

/**
 * Economic model of the Solana protocol. Integer token movement is exact for
 * implemented constant-product, par, lock, fee and cap arithmetic. Interactive
 * cross-chain latency is represented as scheduled actor behavior rather than a
 * transaction-by-transaction emulation.
 */
export class ProtocolModel {
  readonly ledger = new Ledger();
  readonly vaults: VaultState[] = [];
  readonly lps: LiquidityProviderAgent[] = [];
  readonly keepers: KeeperAgent[] = [];
  readonly liquidators: LiquidatorAgent[] = [];
  readonly internalMarket: ConstantProductMarket;
  readonly externalMarket: ExternalMarket;
  readonly oracle: EndogenousOracle;
  readonly redemptions: RedemptionRequest[] = [];
  readonly auctions: AuctionState[] = [];
  readonly mints: MintRequestModel[] = [];
  readonly events: Array<Record<string, unknown>> = [];

  wsxmrSupply = 0n;
  globalDebt = 0n;
  globalPendingBurnDebt = 0n;
  globalPendingMintDebt = 0n;
  badDebt = 0n;
  realizedLossCollateral = 0n;
  realizedLossUsd = 0;
  externalCapitalInjected = new Map<string, bigint>();
  unmetRedemptionDemand = 0n;
  redemptionBacklog = 0n;
  redemptionMetrics = {
    requested: 0n, accepted: 0n, rejected: 0n, completedXmr: 0n, collateralCompensated: 0n, cancelledReturned: 0n, unresolved: 0n,
  };
  private mintSeq = 0;
  private burnSeq = 0;
  private mintCursor = 0;
  readonly assumptions: Record<string, unknown> = {};

  constructor(public readonly config: StressConfig) {
    const floor = config.protocol.collateralFloorSolPerXmr;
    const count = config.liquidityProvider.count;
    const idleEach = wsol(config.liquidityProvider.initialIdleCollateralSol);
    const debtEach = wsxmr(config.liquidityProvider.initialDebtWsXmr);
    for (let i = 0; i < count; i++) {
      const id = `lp${i}`;
      this.vaults.push(createVault(`vault${i}`, id, floor, {
        debt: debtEach,
        mintFeeBps: BigInt(config.liquidityProvider.mintFeeBps),
        burnRewardBps: BigInt(config.liquidityProvider.burnRewardBps),
      }));
      this.lps.push(new LiquidityProviderAgent(id, config.liquidityProvider, xmr(config.liquidityProvider.initialXmrInventory), wsol(config.liquidityProvider.maxCollateralTopUpSol ?? '0')));
    }
    this.globalDebt = debtEach * BigInt(count);
    this.wsxmrSupply = this.globalDebt;
    this.globalPendingBurnDebt = 0n;
    this.globalPendingMintDebt = 0n;

    // Fund every initial token allocation explicitly. Initial issuance is not
    // free inventory: the total wsXMR allocation must equal modeled vault debt.
    const usersWs = wsxmr(config.users.initialWsXmr);
    const keeperWs = wsxmr(config.keeper.initialWsXmr);
    const internalWs = wsxmr(config.internalLiquidity?.wsxmr ?? '0');
    const externalWs = config.externalLiquidity.enabled ? wsxmr(config.externalLiquidity.wsxmr) : 0n;
    const liquidatorWs = wsxmr(config.liquidator?.initialWsXmr ?? '0');
    const allocated = usersWs + keeperWs + internalWs + externalWs + liquidatorWs;
    if (allocated !== this.globalDebt) {
      throw new Error(`incomplete economic starting state: initial wsXMR allocations (${allocated}) do not equal initial modeled debt/supply (${this.globalDebt}). Adjust users/keeper/internal/external/liquidator balances; the simulator will not invent inventory.`);
    }
    if (this.globalDebt > wsxmr(config.protocol.globalDebtCapWsXmr)) throw new Error('initial debt exceeds global bootstrap debt cap');
    if (debtEach > wsxmr(config.protocol.vaultDebtCapWsXmr)) throw new Error('initial per-vault debt exceeds vault bootstrap debt cap');

    this.ledger.mintTo('users', 'wsxmr', usersWs);
    if (keeperWs) this.ledger.mintTo('keeper0', 'wsxmr', keeperWs);
    if (internalWs) this.ledger.mintTo('internal-pool', 'wsxmr', internalWs);
    if (externalWs) this.ledger.mintTo('external-pool', 'wsxmr', externalWs);
    if (liquidatorWs) this.ledger.mintTo('liquidator0', 'wsxmr', liquidatorWs);

    const internalCollateral = wsol(config.internalLiquidity?.collateralSol ?? '0');
    const deployedEach = count ? internalCollateral / BigInt(count) : 0n;
    let deployedRemainder = internalCollateral % BigInt(Math.max(1, count));
    for (const v of this.vaults) {
      const extra = deployedRemainder > 0n ? 1n : 0n;
      if (deployedRemainder > 0n) deployedRemainder -= 1n;
      const deployed = deployedEach + extra;
      const lpFunding = idleEach + deployed;
      this.ledger.credit(v.lpId, 'wsol', lpFunding);
      if (idleEach) {
        this.ledger.transfer(v.lpId, `vault:${v.id}`, 'wsol', idleEach);
        v.collateralAmount = idleEach;
      }
      if (deployed) {
        this.ledger.transfer(v.lpId, 'internal-pool', 'wsol', deployed);
        v.deployedCollateral = deployed;
      }
    }

    this.internalMarket = new ConstantProductMarket(0n, 0n, 0n);
    if (internalCollateral > 0n && internalWs > 0n) {
      const boot = this.internalMarket.addBalancedLiquidity(internalCollateral, internalWs);
      // Attribute shares pro-rata to vaults. This models initial co-LP bootstrap
      // liquidity; fees/withdrawals are tracked at aggregate vault level.
      const sharesEach = boot.shares / BigInt(Math.max(1, count));
      for (const v of this.vaults) {
        v.coLpShares = sharesEach;
        v.deployedWsXmr = internalWs / BigInt(Math.max(1, count));
      }
    }

    const extWsol = config.externalLiquidity.enabled ? wsol(config.externalLiquidity.wsol) : 0n;
    if (config.externalLiquidity.enabled && (extWsol > 0n || externalWs > 0n)) {
      this.ledger.credit('external-liquidity-provider', 'wsol', extWsol);
      if (extWsol) this.ledger.transfer('external-liquidity-provider', 'external-pool', 'wsol', extWsol);
      // wsXMR leg was issued directly into pool custody above; the provider's
      // economic ownership is an assumption recorded in reports, not extra supply.
    }
    this.externalMarket = new ExternalMarket(extWsol, externalWs, config.externalLiquidity.enabled && extWsol > 0n && externalWs > 0n);

    // Fund non-protocol actor balances.
    this.ledger.credit('users', 'wsol', wsol(config.users.initialWsol));
    this.ledger.credit('users', 'xmr', xmr(config.users.initialXmr));
    this.ledger.credit('keeper0', 'wsol', wsol(config.keeper.initialWsol));
    this.ledger.credit('liquidator0', 'wsol', wsol(config.liquidator?.initialWsol ?? '0'));
    for (const lp of this.lps) this.ledger.credit(lp.id, 'xmr', lp.xmrInventory);

    this.keepstersInit();
    this.oracle = new EndogenousOracle({
      enabled: config.protocol.oracleEnabled,
      windowsSeconds: config.protocol.twapWindowsSeconds,
      minLiquidityShares: BigInt(config.protocol.minLiquidityShares ?? '1000'),
      minDepthValue: wsol(config.protocol.minDepthValueSol ?? '0'),
      productionRateLimit: config.profile !== 'hypothetical',
    });

    this.assumptions.initialAllocation = {
      usersWsXmr: usersWs.toString(), keeperWsXmr: keeperWs.toString(), internalPoolWsXmr: internalWs.toString(), externalPoolWsXmr: externalWs.toString(), liquidatorWsXmr: liquidatorWs.toString(),
      initialDebt: this.globalDebt.toString(),
      note: 'All initial wsXMR is vault-minted supply. No keeper or pool inventory is created beyond modeled issuance.',
    };
    this.assumptions.interactiveHandshake = 'LP reaction time represents Monero confirmation, secret reveal and Solana inclusion latency in aggregate; separate stagenet evidence is required for real timing.';
    this.assumptions.coLpUnwind = 'Initial implementation uses pro-rata asset-leg reserve withdrawal; exact production short-TWAP value-split and checkpointed fee distribution are marked UNVALIDATED.';
  }

  private keepstersInit(): void {
    this.keepers.push(new KeeperAgent('keeper0', this.config.keeper));
    if (this.config.liquidator) this.liquidators.push(new LiquidatorAgent('liquidator0', this.config.liquidator));
  }

  record(type: string, now: number, data: Record<string, unknown> = {}): void {
    this.events.push({ t: now, type, ...data });
  }

  thresholdFor(v: VaultState, risk?: OracleRiskSnapshot): bigint {
    if (risk?.active && risk.mintThreshold > v.thresholdLamportsPerWsXmr) return risk.mintThreshold;
    return v.thresholdLamportsPerWsXmr;
  }

  oracleRisk(now: number): OracleRiskSnapshot {
    // Coarse but explicit credit model: user-requested positions receive the
    // production 50% credit; LP self-opens receive zero. Mixed books require a
    // per-position ledger upgrade and are not claimed as exact.
    const userSource = this.config.internalLiquidity?.userSource ?? 'users';
    const creditBps = userSource === 'lp-self' ? 0n : BigInt(Math.floor(this.config.protocol.externalCreditBps ?? 5000));
    const externalCredit = this.internalMarket.totalShares * creditBps / 10_000n;
    return this.oracle.snapshot(now, this.internalMarket.totalShares, externalCredit, this.internalMarket.collateralReserve, this.internalMarket.wsxmrReserve);
  }

  protocolBacking(v: VaultState, risk?: OracleRiskSnapshot): bigint {
    if (!risk?.active) return totalBackingStatic(v);
    // Production oracle-active backing: reconstruct the vault-owned collateral
    // leg from invariant shares at the weakest fully-elapsed TWAP price, cap it
    // at original deployed face, then apply the beta haircut. Accrued fees and
    // user-owned pool value are deliberately ignored.
    let weakest = risk.shortPrice;
    if (risk.mediumPrice < weakest) weakest = risk.mediumPrice;
    if (risk.longPrice < weakest) weakest = risk.longPrice;
    const leg = weakest > 0n && v.coLpShares > 0n ? v.coLpShares * integerSqrt(weakest) / 10_000n : 0n;
    const capped = leg < v.deployedCollateral ? leg : v.deployedCollateral;
    return freeCollateral(v) + capped * 7_000n / 10_000n;
  }

  kickBacking(v: VaultState, risk?: OracleRiskSnapshot): bigint {
    if (!risk?.active) return kickBackingStatic(v);
    const burn = v.burnLockedCollateral < v.lockedCollateral ? v.burnLockedCollateral : v.lockedCollateral;
    return this.protocolBacking(v, risk) + burn;
  }

  private chooseMintVault(amount: bigint, now: number): { vault?: VaultState; threshold: bigint; bond: bigint; reason?: string } {
    const risk = this.oracleRisk(now);
    for (let i = 0; i < this.vaults.length; i++) {
      const v = this.vaults[(this.mintCursor + i) % this.vaults.length];
      if (!v.active || v.kickActive || v.frozen) continue;
      const threshold = this.thresholdFor(v, risk);
      const backing = this.protocolBacking(v, risk);
      const cap = mintCapacity(v, backing, threshold);
      const globalCap = wsxmr(this.config.protocol.globalDebtCapWsXmr);
      const vaultCap = wsxmr(this.config.protocol.vaultDebtCapWsXmr);
      if (this.globalDebt + this.globalPendingMintDebt + amount > globalCap) return { threshold, bond: 0n, reason: 'global bootstrap debt cap exceeded' };
      if (v.debt + v.pendingDebt + amount > vaultCap) continue;
      if (v.maxMintWsXmr > 0n && amount > v.maxMintWsXmr) continue;
      if (cap >= amount) {
        this.mintCursor = (this.mintCursor + i + 1) % this.vaults.length;
        return { vault: v, threshold, bond: parLockFor(amount, threshold) };
      }
    }
    return { threshold: this.vaults[0]?.thresholdLamportsPerWsXmr ?? 0n, bond: 0n, reason: 'insufficient collateralized mint capacity' };
  }

  requestMint(user: string, amount: bigint, now: number): MintRequestModel | null {
    if (amount <= 0n) return null;
    const nativeXmr = amount * XMR_TO_WSXMR_DIVISOR;
    if (this.ledger.get(user, 'xmr') < nativeXmr) {
      this.record('mint_rejected', now, { amount: wsxmrFloat(amount), reason: 'user has no modeled XMR funding' });
      return null;
    }
    const choice = this.chooseMintVault(amount, now);
    if (!choice.vault) {
      this.record('mint_rejected', now, { amount: wsxmrFloat(amount), reason: choice.reason ?? 'no vault capacity' });
      return null;
    }
    const v = choice.vault;
    const lp = this.lps.find(x => x.id === v.lpId)!;
    const fee = amount * v.mintFeeBps / BPS_DENOMINATOR;
    v.lockedCollateral += choice.bond;
    v.pendingDebt += amount;
    this.globalPendingMintDebt += amount;
    const reaction = Math.max(1, Number(lp.config.reactionSeconds ?? 300));
    const req: MintRequestModel = {
      id: ++this.mintSeq,
      user,
      vaultId: v.id,
      amount,
      fee,
      bond: choice.bond,
      requestedAt: now,
      executeAt: now + reaction,
      timeoutAt: now + DEFAULT_MINT_TIMEOUT_SECONDS,
      status: 'pending',
    };
    this.mints.push(req);
    this.record('mint_requested', now, { id: req.id, vault: v.id, amount: wsxmrFloat(amount), fee: wsxmrFloat(fee), bondSol: wsolFloat(choice.bond) });
    return req;
  }

  processMints(now: number): void {
    for (const req of this.mints) {
      if (req.status !== 'pending') continue;
      const v = this.vaults.find(x => x.id === req.vaultId)!;
      const lp = this.lps.find(x => x.id === v.lpId)!;
      if (!lp.isAvailable(now) || v.kickActive || v.frozen) {
        if (now >= req.timeoutAt || !lp.isAvailable(now)) {
          // While unavailable the request cannot progress. In production expiry is
          // crank/timeout dependent; permanent outage cancels rather than minting.
          if (!lp.isAvailable(now) || now >= req.timeoutAt) {
            req.status = 'cancelled';
            v.lockedCollateral -= req.bond;
            v.pendingDebt -= req.amount;
            this.globalPendingMintDebt -= req.amount;
            this.record('mint_cancelled', now, { id: req.id, reason: 'LP unavailable or timeout' });
          }
        }
        continue;
      }
      if (now < req.executeAt) continue;
      const nativeXmr = req.amount * XMR_TO_WSXMR_DIVISOR;
      if (this.ledger.get(req.user, 'xmr') < nativeXmr) {
        req.status = 'cancelled';
        v.lockedCollateral -= req.bond;
        v.pendingDebt -= req.amount;
        this.globalPendingMintDebt -= req.amount;
        this.record('mint_cancelled', now, { id: req.id, reason: 'user XMR deposit absent at settlement model time' });
        continue;
      }
      this.ledger.transfer(req.user, lp.id, 'xmr', nativeXmr);
      lp.xmrInventory += nativeXmr;
      v.lockedCollateral -= req.bond;
      v.pendingDebt -= req.amount;
      v.debt += req.amount;
      this.globalPendingMintDebt -= req.amount;
      this.globalDebt += req.amount;
      const net = req.amount - req.fee;
      this.ledger.mintTo(req.user, 'wsxmr', net);
      if (req.fee) this.ledger.mintTo(lp.id, 'wsxmr', req.fee);
      lp.mintFeeRevenueWsXmr += req.fee;
      this.wsxmrSupply += req.amount;
      req.status = 'completed';
      this.record('mint_completed', now, { id: req.id, amount: wsxmrFloat(req.amount), fee: wsxmrFloat(req.fee) });
    }
  }

  requestBurn(user: string, amount: bigint, now: number, vaultId?: string): RedemptionRequest | null {
    if (amount <= 0n) return null;
    this.redemptionMetrics.requested += amount;
    const candidates = this.vaults.filter(v => (!vaultId || v.id === vaultId) && v.active && !v.kickActive && !v.frozen);
    let selected: VaultState | undefined;
    let lock = { par: 0n, lock: 0n, reward: 0n, total: 0n };
    const risk = this.oracleRisk(now);
    for (const v of candidates) {
      const redeemableDebt = v.debt - v.pendingBurnDebt - v.abandonedBurnDebt;
      if (amount > redeemableDebt || v.activeBurnCount >= 50) continue;
      const threshold = this.thresholdFor(v, risk);
      lock = burnLockFor(amount, threshold, v.burnRewardBps);
      const free = freeCollateral(v);
      // Production additionally requires remaining idle collateral to back all
      // pending mint debt at the effective threshold after reserving this burn.
      const remaining = free > lock.total ? free - lock.total : 0n;
      const pendingRequirement = v.pendingDebt > 0n ? requiredCollateral(v.pendingDebt, threshold) : 0n;
      if (free >= lock.total && remaining >= pendingRequirement) { selected = v; break; }
    }
    if (!selected) {
      this.redemptionMetrics.rejected += amount;
      // Aggregate users are not individually identified, so repeated retries of
      // the same economic demand cannot be distinguished from new demand. Track
      // a conservative stock estimate rather than cumulative retry volume: the
      // observable unmet queue is at least the largest currently rejected request,
      // and is reduced when later burns are accepted.
      if (amount > this.unmetRedemptionDemand) this.unmetRedemptionDemand = amount;
      this.record('burn_rejected', now, { amount: wsxmrFloat(amount), reason: 'no vault with debt and sufficient idle collateral lock' });
      return null;
    }
    if (this.ledger.get(user, 'wsxmr') < amount) {
      this.redemptionMetrics.rejected += amount;
      // A request the user cannot fund is not unmet protocol redemption capacity.
      // It is rejected demand noise and must not inflate the unmet-demand metric.
      this.record('burn_rejected', now, { amount: wsxmrFloat(amount), reason: 'user lacks wsXMR' });
      return null;
    }

    const v = selected;
    this.ledger.burn(user, 'wsxmr', amount);
    this.wsxmrSupply -= amount;
    v.lockedCollateral += lock.total;
    v.burnLockedCollateral += lock.total;
    v.activeBurnCount += 1;
    v.pendingBurnDebt += amount;
    this.globalPendingBurnDebt += amount;
    const lp = this.lps.find(x => x.id === v.lpId)!;
    const native = amount * XMR_TO_WSXMR_DIVISOR;
    const canPropose = lp.isAvailable(now) && lp.xmrInventory >= native;
    const reaction = Math.max(1, Number(lp.config.reactionSeconds ?? 300));
    const req: RedemptionRequest = {
      id: ++this.burnSeq,
      vaultId: v.id,
      user,
      amount,
      requestedAt: now,
      proposeAt: canPropose ? now + reaction : undefined,
      resolveAt: canPropose ? now + reaction * 2 : now + DEFAULT_BURN_TIMEOUT_SECONDS,
      status: canPropose ? 'proposed' : 'requested',
      lockedCollateral: lock.lock,
      rewardCollateral: lock.reward,
      parCollateral: lock.par,
      reason: canPropose ? undefined : 'LP offline or lacks native XMR inventory',
    };
    this.redemptions.push(req);
    this.redemptionMetrics.accepted += amount;
    if (this.unmetRedemptionDemand > 0n) this.unmetRedemptionDemand = this.unmetRedemptionDemand > amount ? this.unmetRedemptionDemand - amount : 0n;
    this.redemptionBacklog += amount;
    this.record('burn_requested', now, { id: req.id, vault: v.id, amount: wsxmrFloat(amount), status: req.status, lockSol: wsolFloat(lock.total) });
    return req;
  }

  processBurns(now: number): void {
    for (const req of this.redemptions) {
      if (!['requested', 'proposed'].includes(req.status)) continue;
      const v = this.vaults.find(x => x.id === req.vaultId)!;
      const lp = this.lps.find(x => x.id === v.lpId)!;
      const native = req.amount * XMR_TO_WSXMR_DIVISOR;
      if (req.status === 'requested' && lp.isAvailable(now) && lp.xmrInventory >= native) {
        const reaction = Math.max(1, Number(lp.config.reactionSeconds ?? 300));
        req.status = 'proposed';
        req.proposeAt = now + reaction;
        req.resolveAt = now + reaction * 2;
        this.record('burn_proposed', now, { id: req.id });
      }
      if (req.status === 'proposed' && lp.isAvailable(now) && lp.xmrInventory >= native && req.proposeAt != null && now >= req.proposeAt) {
        // Successful completion: user receives native XMR off-chain, protocol debt
        // settles, the 1.3x par lock is released and only the configured reward leaves.
        this.ledger.transfer(lp.id, req.user, 'xmr', native);
        lp.xmrInventory -= native;
        const total = req.lockedCollateral + req.rewardCollateral;
        v.lockedCollateral -= total;
        v.burnLockedCollateral -= total;
        if (req.rewardCollateral) {
          this.ledger.transfer(`vault:${v.id}`, req.user, 'wsol', req.rewardCollateral);
          v.collateralAmount -= req.rewardCollateral;
          lp.burnRewardsPaidCollateral += req.rewardCollateral;
        }
        v.pendingBurnDebt -= req.amount;
        v.debt -= req.amount;
        v.activeBurnCount -= 1;
        this.globalPendingBurnDebt -= req.amount;
        this.globalDebt -= req.amount;
        req.status = 'completed';
        this.redemptionBacklog -= req.amount;
        this.redemptionMetrics.completedXmr += req.amount;
        this.record('burn_completed', now, { id: req.id, amount: wsxmrFloat(req.amount), rewardSol: wsolFloat(req.rewardCollateral) });
        continue;
      }
      if (now >= req.resolveAt) {
        const total = req.lockedCollateral + req.rewardCollateral;
        v.lockedCollateral -= total;
        v.burnLockedCollateral -= total;
        v.pendingBurnDebt -= req.amount;
        v.activeBurnCount -= 1;
        this.globalPendingBurnDebt -= req.amount;
        if (req.status === 'requested') {
          // No LP proposal/shared address existed. Production cancellation restores wsXMR.
          this.ledger.mintTo(req.user, 'wsxmr', req.amount);
          this.wsxmrSupply += req.amount;
          req.status = 'cancelled';
          this.redemptionMetrics.cancelledReturned += req.amount;
          this.record('burn_cancelled', now, { id: req.id, amount: wsxmrFloat(req.amount), reason: req.reason ?? 'timeout before proposal' });
        } else {
          // After proposal the holder can force-settle/slash par collateral. This
          // is collateral compensation, not a completed native-XMR redemption.
          const payout = req.parCollateral <= v.collateralAmount ? req.parCollateral : v.collateralAmount;
          if (payout) {
            this.ledger.transfer(`vault:${v.id}`, req.user, 'wsol', payout);
            v.collateralAmount -= payout;
          }
          v.debt -= req.amount;
          this.globalDebt -= req.amount;
          req.status = 'slashed';
          this.redemptionMetrics.collateralCompensated += req.amount;
          const shortfall = req.parCollateral - payout;
          if (shortfall > 0n) this.realizedLossCollateral += shortfall;
          lp.forcedLossesCollateral += payout;
          this.record('burn_slashed', now, { id: req.id, amount: wsxmrFloat(req.amount), payoutSol: wsolFloat(payout), shortfallSol: wsolFloat(shortfall) });
        }
        this.redemptionBacklog -= req.amount;
      }
    }
    this.redemptionMetrics.unresolved = this.redemptionBacklog;
  }

  swapInternal(actor: string, input: 'collateral' | 'wsxmr', amount: bigint, now: number): bigint {
    const asset = input === 'collateral' ? 'wsol' : 'wsxmr';
    if (this.ledger.get(actor, asset) < amount) return 0n;
    try {
      const result = this.internalMarket.applySwap(amount, input, now);
      const outAsset = input === 'collateral' ? 'wsxmr' : 'wsol';
      this.ledger.transfer(actor, 'internal-pool', asset, amount);
      this.ledger.transfer('internal-pool', actor, outAsset, result.amountOut);
      this.record('internal_swap', now, { actor, input, amountIn: asset === 'wsol' ? wsolFloat(amount) : wsxmrFloat(amount), amountOut: outAsset === 'wsol' ? wsolFloat(result.amountOut) : wsxmrFloat(result.amountOut) });
      return result.amountOut;
    } catch (e) {
      this.record('internal_swap_failed', now, { actor, input, reason: (e as Error).message });
      return 0n;
    }
  }

  swapExternal(actor: string, input: 'collateral' | 'wsxmr', amount: bigint, now: number): bigint {
    if (!this.externalMarket.present) return 0n;
    const asset = input === 'collateral' ? 'wsol' : 'wsxmr';
    if (this.ledger.get(actor, asset) < amount) return 0n;
    try {
      const result = this.externalMarket.applySwap(amount, input, now);
      const outAsset = input === 'collateral' ? 'wsxmr' : 'wsol';
      this.ledger.transfer(actor, 'external-pool', asset, amount);
      this.ledger.transfer('external-pool', actor, outAsset, result.amountOut);
      this.record('external_swap', now, { actor, input, amountIn: asset === 'wsol' ? wsolFloat(amount) : wsxmrFloat(amount), amountOut: outAsset === 'wsol' ? wsolFloat(result.amountOut) : wsxmrFloat(result.amountOut) });
      return result.amountOut;
    } catch {
      return 0n;
    }
  }

  keeperTick(now: number, referenceSolPerXmr: number): void {
    const keeper = this.keepers[0];
    if (!keeper || !keeper.isAvailable(now)) return;
    if (keeper.config.automaticReplenishment && now - keeper.lastTradeTime >= (keeper.config.replenishmentDelaySeconds ?? 3600)) {
      // Replenishment is an explicit external-market purchase, never free inventory.
      // It consumes the opposite token or keeper WSOL and is bounded by finite liquidity.
      const wsxmrBal = this.ledger.get('keeper0', 'wsxmr');
      const wsolBal = this.ledger.get('keeper0', 'wsol');
      if (wsxmrBal === 0n && wsolBal > 0n && this.externalMarket.present) {
        const spend = wsolBal / 10n;
        if (spend > 0n) {
          const got = this.swapExternal('keeper0', 'collateral', spend, now);
          if (got > 0n) this.record('keeper_replenished', now, { side: 'wsxmr', spentSol: wsolFloat(spend), acquiredWsXmr: wsxmrFloat(got), source: 'external market purchase' });
        }
      } else if (wsolBal === 0n && wsxmrBal > 0n && this.externalMarket.present) {
        const spend = wsxmrBal / 10n;
        if (spend > 0n) {
          const got = this.swapExternal('keeper0', 'wsxmr', spend, now);
          if (got > 0n) this.record('keeper_replenished', now, { side: 'wsol', spentWsXmr: wsxmrFloat(spend), acquiredSol: wsolFloat(got), source: 'external market sale' });
        }
      }
    }
    if (now - keeper.lastTradeTime < keeper.config.reactionSeconds) return;
    if (this.internalMarket.collateralReserve === 0n || this.internalMarket.wsxmrReserve === 0n) return;
    const spot = Number(this.internalMarket.spotPriceRaw()) / Number(COLLATERAL_DECIMALS);
    const deviationBps = (spot / referenceSolPerXmr - 1) * 10_000;
    const minProfit = keeper.config.minProfitBps ?? 20;
    if (Math.abs(deviationBps) < minProfit) return;
    const maxFrac = keeper.config.maxTradeFractionOfPool ?? 0.1;
    // Positive deviation means wsXMR expensive internally (too much collateral per wsXMR): sell wsXMR.
    if (deviationBps > 0) {
      const budget = this.ledger.get('keeper0', 'wsxmr');
      const poolBound = this.internalMarket.wsxmrReserve * BigInt(Math.max(1, Math.floor(maxFrac * 10_000))) / 10_000n;
      // Size crudely proportional to deviation, capped by finite inventory.
      const desired = poolBound * BigInt(Math.min(1000, Math.floor(Math.abs(deviationBps)))) / 10_000n;
      const amount = budget < desired ? budget : desired;
      if (amount <= 0n) {
        keeper.exhaustionEvents++;
        this.record('keeper_inventory_exhausted', now, { side: 'wsxmr', deviationBps });
      } else {
        keeper.lastTradeTime = now; keeper.trades++;
        this.swapInternal('keeper0', 'wsxmr', amount, now);
      }
    } else {
      const budget = this.ledger.get('keeper0', 'wsol');
      const poolBound = this.internalMarket.collateralReserve * BigInt(Math.max(1, Math.floor(maxFrac * 10_000))) / 10_000n;
      const desired = poolBound * BigInt(Math.min(1000, Math.floor(Math.abs(deviationBps)))) / 10_000n;
      const amount = budget < desired ? budget : desired;
      if (amount <= 0n) {
        keeper.exhaustionEvents++;
        this.record('keeper_inventory_exhausted', now, { side: 'wsol', deviationBps });
      } else {
        keeper.lastTradeTime = now; keeper.trades++;
        this.swapInternal('keeper0', 'collateral', amount, now);
      }
    }
  }

  externalMarketTick(now: number, referenceSolPerXmr: number): void {
    if (!this.externalMarket.present) return;
    // Independent external arbitrage capital is finite and explicit. A small
    // representative arbitrageur pushes the external pool toward the reference
    // using only provider-funded inventory accounted in the ledger.
    const spot = Number(this.externalMarket.spotPriceRaw()) / Number(COLLATERAL_DECIMALS);
    const dev = spot / referenceSolPerXmr - 1;
    if (Math.abs(dev) < 0.001) return;
    const actor = 'external-arbitrageur';
    if (!this.externalCapitalInjected.has('external-arb-initialized')) {
      // Explicitly funded finite arbitrage float, sized as 10% of external pool.
      const wsolFloatCapital = this.externalMarket.collateralReserve / 10n;
      // Only WSOL is injected as external arbitrage float. wsXMR must be acquired
      // through executable market trades or already-held inventory; none is fabricated.
      this.ledger.credit(actor, 'wsol', wsolFloatCapital);
      this.externalCapitalInjected.set('external-arb-initialized', 1n);
      this.assumptions.externalArbitrageur = `Finite external arbitrage float initialized at 10% of external pool: ${wsolFloatCapital} lamports WSOL and zero initial wsXMR.`;
    }
    const cap = dev > 0 ? this.ledger.get(actor, 'wsxmr') : this.ledger.get(actor, 'wsol');
    const reserve = dev > 0 ? this.externalMarket.wsxmrReserve : this.externalMarket.collateralReserve;
    const amount = cap < reserve / 1000n ? cap : reserve / 1000n;
    if (amount > 0n) this.swapExternal(actor, dev > 0 ? 'wsxmr' : 'collateral', amount, now);
  }


  /** Add user-supplied proportional internal liquidity using only existing balances. */
  addUserLiquidity(user: string, wsxmrAmount: bigint, collateralAmount: bigint, now: number): bigint {
    if (wsxmrAmount <= 0n || collateralAmount <= 0n) return 0n;
    if (this.internalMarket.totalShares > 0n) {
      const required = this.internalMarket.proportionalCollateral(wsxmrAmount);
      if (required > collateralAmount) {
        this.record('liquidity_add_failed', now, { actor: user, reason: 'insufficient proportional collateral', requiredSol: wsolFloat(required) });
        return 0n;
      }
      collateralAmount = required;
    }
    if (this.ledger.get(user, 'wsxmr') < wsxmrAmount || this.ledger.get(user, 'wsol') < collateralAmount) {
      this.record('liquidity_add_failed', now, { actor: user, reason: 'actor lacks finite inventory' });
      return 0n;
    }
    try {
      const out = this.internalMarket.addBalancedLiquidity(collateralAmount, wsxmrAmount);
      this.ledger.transfer(user, 'internal-pool', 'wsol', out.collateralUsed);
      this.ledger.transfer(user, 'internal-pool', 'wsxmr', out.wsxmrUsed);
      this.record('liquidity_added', now, { actor: user, collateralSol: wsolFloat(out.collateralUsed), wsxmr: wsxmrFloat(out.wsxmrUsed), shares: out.shares.toString(), ownership: 'unattributed user liquidity in v1 aggregate model' });
      return out.shares;
    } catch (e) {
      this.record('liquidity_add_failed', now, { actor: user, reason: (e as Error).message });
      return 0n;
    }
  }

  unwindAllCoLp(v: VaultState, now: number): void {
    if (v.coLpShares <= 0n) return;
    const shares = v.coLpShares > this.internalMarket.totalShares ? this.internalMarket.totalShares : v.coLpShares;
    const out = this.internalMarket.removeLiquidity(shares);
    // UNVALIDATED approximation: asset-leg withdrawal. Production performs a
    // short-TWAP value split and checkpointed fee allocation; differential tests
    // must cover that before oracle-active fidelity is claimed.
    this.ledger.transfer('internal-pool', `vault:${v.id}`, 'wsol', out.collateralOut);
    this.ledger.transfer('internal-pool', 'users', 'wsxmr', out.wsxmrOut);
    v.collateralAmount += out.collateralOut;
    v.deployedCollateral = 0n;
    v.deployedWsXmr = 0n;
    v.coLpShares = 0n;
    this.record('colp_unwound', now, { vault: v.id, collateralSol: wsolFloat(out.collateralOut), wsxmr: wsxmrFloat(out.wsxmrOut), approximation: 'asset-leg' });
  }

  maybeKick(now: number): void {
    const liquidator = this.liquidators[0];
    if (!liquidator) return;
    const risk = this.oracleRisk(now);
    for (const v of this.vaults) {
      if (!v.active || v.frozen || v.kickActive || v.debt <= 0n) continue;
      const threshold = risk.active ? risk.liquidationThreshold : staticLiquidationThreshold(v);
      const backing = this.kickBacking(v, risk);
      if (backing >= requiredCollateral(v.debt, threshold)) continue;
      const nominal = freeCollateral(v) + v.deployedCollateral;
      const bondRaw = nominal * KICK_BOND_BPS / BPS_DENOMINATOR;
      const bond = bondRaw > KICK_BOND_MIN_COLLATERAL ? bondRaw : KICK_BOND_MIN_COLLATERAL;
      if (this.ledger.get('liquidator0', 'wsol') < bond) {
        liquidator.skippedNoFunding++;
        this.record('kick_skipped', now, { vault: v.id, reason: 'liquidator lacks kick bond', bondSol: wsolFloat(bond) });
        continue;
      }
      this.ledger.transfer('liquidator0', `auction:${v.id}`, 'wsol', bond);
      const auction: AuctionState = {
        vaultId: v.id,
        kicker: 'liquidator0',
        bond,
        kickTime: now,
        openTime: 0,
        auctionEnd: now + KICK_GRACE_SECONDS + AUCTION_OPEN_DELAY_SECONDS + AUCTION_DURATION_SECONDS_PLACEHOLDER,
        offeredCollateral: 0n,
        opened: false,
        active: true,
        phase: 'grace',
      };
      this.auctions.push(auction);
      v.kickActive = true;
      this.record('kick_started', now, { vault: v.id, bondSol: wsolFloat(bond), backingSol: wsolFloat(backing), debtWsXmr: wsxmrFloat(v.debt), oracleActive: risk.active });
    }
  }

  processAuctions(now: number, referenceSolPerXmr: number): void {
    const liquidator = this.liquidators[0];
    if (!liquidator) return;
    for (const a of this.auctions) {
      if (!a.active) continue;
      const v = this.vaults.find(x => x.id === a.vaultId)!;
      if (a.phase === 'grace' && now >= a.kickTime + KICK_GRACE_SECONDS) {
        this.unwindAllCoLp(v, now);
        a.opened = true;
        a.openTime = now;
        a.auctionEnd = now + AUCTION_OPEN_DELAY_SECONDS + AUCTION_DURATION_SECONDS_PLACEHOLDER;
        a.offeredCollateral = freeCollateral(v);
        a.phase = 'opening';
        this.record('auction_opened', now, { vault: v.id, offeredSol: wsolFloat(a.offeredCollateral) });
      }
      if (a.phase === 'opening' && now >= a.openTime + AUCTION_OPEN_DELAY_SECONDS) {
        a.phase = 'active';
        this.record('auction_active', now, { vault: v.id });
      }
      if (a.phase !== 'active') {
        if (now >= a.auctionEnd && a.phase !== 'settled') {
          a.phase = 'frozen'; a.active = false; v.frozen = true; v.kickActive = false;
          this.record('auction_inconclusive', now, { vault: v.id });
        }
        continue;
      }
      if (now >= a.auctionEnd) {
        a.phase = 'frozen'; a.active = false; v.frozen = true; v.kickActive = false;
        // Inconclusive-auction bond is forfeited to vault equity in production.
        this.ledger.transfer(`auction:${v.id}`, `vault:${v.id}`, 'wsol', a.bond);
        v.collateralAmount += a.bond;
        this.record('auction_inconclusive', now, { vault: v.id, bondForfeitedSol: wsolFloat(a.bond) });
        continue;
      }
      const maxDebt = wsxmr(liquidator.config.maxVaultDebtWsXmr);
      if (v.debt > maxDebt) { liquidator.skippedNoFunding++; continue; }
      // Tranche liquidation parity with on-chain bid(wsxmr_amount): each tick
      // the liquidator clears as much auctionable debt as it can fund. The
      // auction (and the escrowed kicker bond) stays open until a tranche
      // zeroes the circulating debt; partial tranches pay out immediately.
      const auctionable = v.debt > v.abandonedBurnDebt ? v.debt - v.abandonedBurnDebt : 0n;
      if (auctionable <= 0n) {
        // Only abandoned burn liability (or zero debt) remains — a cure
        // outcome, so the kicker bond refunds exactly like a grace cure.
        this.ledger.transfer(`auction:${v.id}`, 'liquidator0', 'wsol', a.bond);
        a.phase = 'settled'; a.active = false; a.settledAt = now; a.clearingBps = 10_000n;
        a.offeredCollateral = 0n;
        v.kickActive = false;
        this.record('auction_settled', now, { vault: v.id, debtWsXmr: 0, payoutSol: 0, clearingBps: 10_000, trancheWsXmr: 0, finalClear: true, cure: true });
        continue;
      }
      const bps = auctionBps(now, a.openTime, AUCTION_OPEN_DELAY_SECONDS, AUCTION_DURATION_SECONDS_PLACEHOLDER);
      const inventory = this.ledger.get('liquidator0', 'wsxmr');
      const fullMissing = auctionable > inventory ? auctionable - inventory : 0n;
      let tranche = auctionable;
      let need = fullMissing;
      let externalNeed = 0n;
      let internalNeed = 0n;
      let otcPlanned = 0n;
      if (fullMissing) {
        // Source from finite external and internal executable liquidity. This is
        // deliberately conservative: no unlimited reference-price market exists.
        externalNeed = this.externalMarket.present ? fullMissing / 20n : 0n;
        const extCap = this.externalMarket.present ? this.externalMarket.wsxmrReserve / 10n : 0n;
        if (externalNeed > extCap) externalNeed = extCap;
        internalNeed = fullMissing - externalNeed;
        const intCap = this.internalMarket.wsxmrReserve / 10n;
        if (internalNeed > intCap) internalNeed = intCap;
        const otcNeed = fullMissing - externalNeed - internalNeed;
        const userFloat = this.ledger.get('users', 'wsxmr') + this.ledger.get('keeper0', 'wsxmr') + this.ledger.get('external-arbitrageur', 'wsxmr');
        otcPlanned = otcNeed < userFloat ? otcNeed : userFloat;
        const sourceable = externalNeed + internalNeed + otcPlanned;
        if (sourceable === 0n) {
          liquidator.skippedNoFunding++;
          this.record('auction_bid_skipped', now, { vault: v.id, reason: 'insufficient executable/user-float wsXMR liquidity', missingWsXmr: wsxmrFloat(fullMissing), userFloatWsXmr: wsxmrFloat(userFloat) });
          continue;
        }
        // Bid only what this tick can fund: inventory plus the sourceable
        // slice. The unsold remainder stays auctionable on later ticks.
        need = sourceable;
        tranche = inventory + need;
      }
      // Fit the sourcing plan to the liquidator's WSOL budget. Tranche bids
      // exist precisely so a budget-constrained liquidator can still clear a
      // slice instead of skipping the whole auction; inventory-only tranches
      // remain possible when the budget cannot fund any sourcing.
      if (need) {
        const budget = this.ledger.get('liquidator0', 'wsol');
        for (let iter = 0; iter < 4; iter++) {
          const ec = externalNeed ? this.externalMarket.executableCollateralCostForWsXmr(externalNeed) : 0n;
          const ic = internalNeed ? this.internalMarket.executableCollateralCostForWsXmr(internalNeed) : 0n;
          if (ec == null || ic == null) break;
          const oc = otcPlanned ? BigInt(Math.ceil(Number(otcPlanned) * referenceSolPerXmr * 10 * 1.01)) : 0n;
          const planCost = (ec ?? 0n) + (ic ?? 0n) + oc;
          if (planCost <= budget || planCost === 0n) break;
          const f = Number(budget) / Number(planCost) * 0.9;
          externalNeed = BigInt(Math.floor(Number(externalNeed) * f));
          internalNeed = BigInt(Math.floor(Number(internalNeed) * f));
          otcPlanned = BigInt(Math.floor(Number(otcPlanned) * f));
          if (externalNeed + internalNeed + otcPlanned === 0n) break;
        }
        need = externalNeed + internalNeed + otcPlanned;
        tranche = inventory + need;
      }
      // On-chain pricing: tranche_offered = offered_collateral * tranche /
      // total_debt, where total_debt includes abandoned burn liability so the
      // exclusion is preserved. The (1 - X(t)) discount remains in the vault
      // and accrues to remaining debt; successive tranches keep a constant
      // collateral-per-debt ratio.
      const trancheOffered = a.offeredCollateral * tranche / v.debt;
      if (trancheOffered === 0n) { liquidator.skippedNoFunding++; continue; }
      const bidderPayout = trancheOffered * bps / 10_000n;
      const surplus = trancheOffered > bidderPayout ? trancheOffered - bidderPayout : 0n;
      const chip = surplus * BigInt(CHIP_BPS) / 10_000n;
      const totalOut = bidderPayout + chip;
      let sourcingCost = 0n;
      if (need) {
        const extCost = externalNeed ? this.externalMarket.executableCollateralCostForWsXmr(externalNeed) ?? null : 0n;
        const intCost = internalNeed ? this.internalMarket.executableCollateralCostForWsXmr(internalNeed) ?? null : 0n;
        // Residual acquisition is a finite OTC purchase from outstanding user
        // float at reference plus a 1% stress premium. It never creates wsXMR
        // and remains capped by actual user balances.
        const otcCost = otcPlanned ? BigInt(Math.ceil(Number(otcPlanned) * referenceSolPerXmr * 10 * 1.01)) : 0n;
        if (extCost == null || intCost == null) {
          liquidator.skippedNoFunding++;
          this.record('auction_bid_skipped', now, { vault: v.id, reason: 'inverse AMM sourcing quote unavailable', missingWsXmr: wsxmrFloat(fullMissing), externalNeedWsXmr: wsxmrFloat(externalNeed), internalNeedWsXmr: wsxmrFloat(internalNeed), extQuoteNull: extCost == null, intQuoteNull: intCost == null });
          continue;
        }
        if (this.ledger.get('liquidator0', 'wsol') < extCost + intCost + otcCost) {
          liquidator.skippedNoFunding++;
          this.record('auction_bid_skipped', now, { vault: v.id, reason: 'liquidator lacks WSOL sourcing budget', missingWsXmr: wsxmrFloat(fullMissing), estimatedCostSol: wsolFloat(extCost + intCost + otcCost), liquidatorWsol: wsolFloat(this.ledger.get('liquidator0', 'wsol')) });
          continue;
        }
        sourcingCost = extCost + intCost + otcCost;
      }
      const payoutSol = wsolFloat(totalOut);
      // Cost = actual sourcing spend for the acquired slice + reference value
      // of the pre-held inventory slice (matches the previous whole-debt model).
      const inventorySlice = inventory < tranche ? inventory : tranche;
      const costSol = wsolFloat(sourcingCost) + wsxmrFloat(inventorySlice) * referenceSolPerXmr;
      const profitMargin = costSol > 0 ? (payoutSol / costSol - 1) * 10_000 : Infinity;
      if (profitMargin < liquidator.config.minProfitBps) {
        liquidator.skippedUnprofitable++;
        continue;
      }
      if (need) {
        const before = this.ledger.get('liquidator0', 'wsxmr');
        if (externalNeed) {
          const cost = this.externalMarket.executableCollateralCostForWsXmr(externalNeed);
          if (cost != null) this.swapExternal('liquidator0', 'collateral', cost, now);
        }
        if (internalNeed) {
          const cost = this.internalMarket.executableCollateralCostForWsXmr(internalNeed);
          if (cost != null) this.swapInternal('liquidator0', 'collateral', cost, now);
        }
        let acquired = this.ledger.get('liquidator0', 'wsxmr') - before;
        const residual = need > acquired ? need - acquired : 0n;
        if (residual) {
          const userFloat = this.ledger.get('users', 'wsxmr');
          const keeperFloat = this.ledger.get('keeper0', 'wsxmr');
          const arbFloat = this.ledger.get('external-arbitrageur', 'wsxmr');
          const buy = residual < userFloat + keeperFloat + arbFloat ? residual : userFloat + keeperFloat + arbFloat;
          if (buy) {
            const cost = BigInt(Math.ceil(Number(buy) * referenceSolPerXmr * 10 * 1.01));
            if (this.ledger.get('liquidator0', 'wsol') >= cost) {
              const fromUsers = buy < userFloat ? buy : userFloat;
              const afterUsers = buy - fromUsers;
              const fromKeeper = afterUsers < keeperFloat ? afterUsers : keeperFloat;
              const fromArb = afterUsers - fromKeeper;
              this.ledger.transfer('liquidator0', 'users', 'wsol', cost);
              if (fromUsers) this.ledger.transfer('users', 'liquidator0', 'wsxmr', fromUsers);
              if (fromKeeper) this.ledger.transfer('keeper0', 'liquidator0', 'wsxmr', fromKeeper);
              if (fromArb) this.ledger.transfer('external-arbitrageur', 'liquidator0', 'wsxmr', fromArb);
              acquired += buy;
              this.record('liquidator_otc_purchase', now, { wsxmr: wsxmrFloat(buy), costSol: wsolFloat(cost), fromUsersWsXmr: wsxmrFloat(fromUsers), fromKeeperWsXmr: wsxmrFloat(fromKeeper) });
            }
          }
        }
      }
      // Settle the tranche the liquidator can actually cover after sourcing;
      // a shortfall shrinks the tranche rather than skipping the bid.
      const settleTranche = auctionable < this.ledger.get('liquidator0', 'wsxmr')
        ? auctionable
        : this.ledger.get('liquidator0', 'wsxmr');
      if (settleTranche === 0n) { liquidator.skippedNoFunding++; continue; }
      const settleOffered = a.offeredCollateral * settleTranche / v.debt;
      if (settleOffered === 0n) { liquidator.skippedNoFunding++; continue; }
      const settlePayout = settleOffered * bps / 10_000n;
      const settleSurplus = settleOffered > settlePayout ? settleOffered - settlePayout : 0n;
      const settleChip = settleSurplus * BigInt(CHIP_BPS) / 10_000n;
      const settleOut = settlePayout + settleChip;
      const finalClear = settleTranche >= auctionable;
      this.ledger.burn('liquidator0', 'wsxmr', settleTranche);
      this.wsxmrSupply -= settleTranche;
      a.offeredCollateral = a.offeredCollateral > settleOffered ? a.offeredCollateral - settleOffered : 0n;
      v.debt -= settleTranche;
      this.globalDebt -= settleTranche;
      if (settleOut) {
        this.ledger.transfer(`vault:${v.id}`, 'liquidator0', 'wsol', settleOut);
        v.collateralAmount -= settleOut;
      }
      if (finalClear) {
        // The bond refunds only on the tranche that zeroes circulating debt.
        this.ledger.transfer(`auction:${v.id}`, 'liquidator0', 'wsol', a.bond);
        a.phase = 'settled'; a.active = false; a.settledAt = now; a.clearingBps = bps;
        a.offeredCollateral = 0n;
        v.kickActive = false;
      }
      liquidator.bids++; liquidator.collateralAcquired += settleOut; liquidator.debtRetired += settleTranche;
      this.record(finalClear ? 'auction_settled' : 'auction_tranche_settled', now, {
        vault: v.id, debtWsXmr: wsxmrFloat(settleTranche), remainingDebtWsXmr: wsxmrFloat(v.debt - v.abandonedBurnDebt > 0n ? v.debt - v.abandonedBurnDebt : 0n),
        payoutSol: wsolFloat(settleOut), clearingBps: Number(bps), sourcingCostSol: wsolFloat(sourcingCost), profitBps: profitMargin, finalClear,
      });
    }
  }

  redeemPar(user: string, vaultId: string, amount: bigint, now: number): bigint {
    const v = this.vaults.find(x => x.id === vaultId);
    if (!v || (!v.kickActive && !v.frozen) || v.debt <= 0n || this.ledger.get(user, 'wsxmr') < amount) return 0n;
    const auctionOpen = this.auctions.some(a => a.vaultId === v.id && a.opened);
    if (!auctionOpen && !v.frozen) return 0n;
    const redeemableDebt = v.debt - v.pendingBurnDebt - v.abandonedBurnDebt;
    if (amount > redeemableDebt) amount = redeemableDebt;
    const free = freeCollateral(v);
    const payout = proRataRedemptionPayout(amount, v.debt, free, v.thresholdLamportsPerWsXmr);
    this.ledger.burn(user, 'wsxmr', amount);
    this.wsxmrSupply -= amount;
    v.debt -= amount;
    this.globalDebt -= amount;
    if (payout) {
      this.ledger.transfer(`vault:${v.id}`, user, 'wsol', payout);
      v.collateralAmount -= payout;
      for (const a of this.auctions) if (a.vaultId === v.id && a.active) a.offeredCollateral = a.offeredCollateral > payout ? a.offeredCollateral - payout : 0n;
    }
    this.record('redeem_par', now, { user, vault: v.id, amount: wsxmrFloat(amount), payoutSol: wsolFloat(payout) });
    return payout;
  }

  private lpTopUpTick(now: number): void {
    const risk = this.oracleRisk(now);
    for (const [i, v] of this.vaults.entries()) {
      const lp = this.lps[i];
      if (!lp || !lp.isAvailable(now) || lp.config.availability === 'capital-constrained' || lp.collateralTopUpRemaining <= 0n || v.debt <= 0n || v.frozen) continue;
      const threshold = risk.active ? risk.mintThreshold : v.thresholdLamportsPerWsXmr;
      const backing = this.protocolBacking(v, risk);
      const required = requiredCollateral(v.debt, threshold);
      // Top up before the exact liquidation boundary when capital policy allows.
      const target = required * 110n / 100n;
      if (backing >= target) continue;
      const deficit = target - backing;
      const amount = deficit < lp.collateralTopUpRemaining ? deficit : lp.collateralTopUpRemaining;
      if (amount <= 0n) continue;
      // Finite operator capital enters the ledger only at the explicit moment of use.
      this.ledger.credit(lp.id, 'wsol', amount);
      this.ledger.transfer(lp.id, `vault:${v.id}`, 'wsol', amount);
      v.collateralAmount += amount;
      lp.collateralTopUpRemaining -= amount;
      this.record('lp_collateral_topup', now, { vault: v.id, amountSol: wsolFloat(amount), remainingBudgetSol: wsolFloat(lp.collateralTopUpRemaining), fundingSource: 'configured finite operator top-up budget' });
    }
  }

  tick(now: number, dt: number, referenceSolPerXmr: number): void {
    for (const lp of this.lps) lp.tick(now, dt);
    for (const k of this.keepers) k.tick(now, dt);
    this.processMints(now);
    this.processBurns(now);
    this.keeperTick(now, referenceSolPerXmr);
    this.externalMarketTick(now, referenceSolPerXmr);
    this.lpTopUpTick(now);
    this.maybeKick(now);
    this.processAuctions(now, referenceSolPerXmr);
    this.oracle.record(now, this.internalMarket.spotPriceRaw(), this.internalMarket.totalShares);
  }

  valuation(referenceSolPerXmr: number, now = 0): ValuationSnapshot {
    const risk = this.oracleRisk(now);
    let protocolBacking = 0n;
    let realizable = 0n;
    for (const v of this.vaults) {
      protocolBacking += this.protocolBacking(v, risk);
      // Realizable value is deliberately stricter than protocol backing: deployed
      // liquidity is haircut and in-flight locks are not treated as instantly liquid.
      realizable += v.collateralAmount + v.deployedCollateral * 7_000n / 10_000n;
    }
    const debtSol = Number(this.globalDebt) / 1e8 * referenceSolPerXmr;
    const backingSol = wsolFloat(protocolBacking);
    const realizableSol = wsolFloat(realizable);
    const economicShortfall = Math.max(0, debtSol - realizableSol);
    // Protocol coverage is intentionally distinct from economic coverage: the
    // static beta values obligations at the declared/static floor, while economic
    // coverage values the same wsXMR debt at external reference market prices.
    let protocolRequiredRaw = 0n;
    for (const v of this.vaults) {
      const threshold = risk.active && risk.mintThreshold > v.thresholdLamportsPerWsXmr ? risk.mintThreshold : v.thresholdLamportsPerWsXmr;
      protocolRequiredRaw += requiredCollateral(v.debt, threshold);
    }
    const protocolRequiredSol = wsolFloat(protocolRequiredRaw);
    return {
      protocolCollateralRaw: protocolBacking,
      realizableCollateralRaw: realizable,
      debtRaw: this.globalDebt,
      supplyRaw: this.wsxmrSupply,
      economicDebtCollateralValue: debtSol,
      protocolCoverage: protocolRequiredSol === 0 ? Infinity : backingSol / protocolRequiredSol,
      economicCoverage: debtSol === 0 ? Infinity : wsolFloat(realizable) / debtSol,
      realizableCoverage: debtSol === 0 ? Infinity : realizableSol / debtSol,
      economicShortfallCollateral: economicShortfall,
    };
  }

  checkInvariants(now: number): InvariantViolation[] {
    const out: InvariantViolation[] = [];
    this.ledger.validateNonNegative(now, out);
    for (const v of this.vaults) {
      for (const [field, value] of Object.entries({ collateralAmount: v.collateralAmount, lockedCollateral: v.lockedCollateral, debt: v.debt, pendingDebt: v.pendingDebt, pendingBurnDebt: v.pendingBurnDebt, deployedCollateral: v.deployedCollateral })) {
        if (value < 0n) out.push({ timeSeconds: now, code: 'NEGATIVE_VAULT_FIELD', message: `${v.id}.${field}=${value}`, severity: 'accounting' });
      }
      if (v.lockedCollateral > v.collateralAmount) out.push({ timeSeconds: now, code: 'LOCK_EXCEEDS_COLLATERAL', message: `${v.id} locked ${v.lockedCollateral} > collateral ${v.collateralAmount}`, severity: 'accounting' });
      const escrow = this.ledger.get(`vault:${v.id}`, 'wsol');
      if (escrow !== v.collateralAmount) out.push({ timeSeconds: now, code: 'VAULT_ESCROW_MISMATCH', message: `${v.id} escrow ${escrow} != state ${v.collateralAmount}`, severity: 'accounting' });
    }
    if (this.ledger.get('internal-pool', 'wsol') !== this.internalMarket.collateralReserve) out.push({ timeSeconds: now, code: 'INTERNAL_COLLATERAL_RESERVE_MISMATCH', message: `${this.ledger.get('internal-pool', 'wsol')} != ${this.internalMarket.collateralReserve}`, severity: 'accounting' });
    if (this.ledger.get('internal-pool', 'wsxmr') !== this.internalMarket.wsxmrReserve) out.push({ timeSeconds: now, code: 'INTERNAL_WSXMR_RESERVE_MISMATCH', message: `${this.ledger.get('internal-pool', 'wsxmr')} != ${this.internalMarket.wsxmrReserve}`, severity: 'accounting' });
    if (this.ledger.total('wsxmr') !== this.wsxmrSupply) out.push({ timeSeconds: now, code: 'SUPPLY_LEDGER_MISMATCH', message: `ledger wsxmr ${this.ledger.total('wsxmr')} != tracked supply ${this.wsxmrSupply}`, severity: 'accounting' });
    let debt = 0n, pendingBurn = 0n, pendingMint = 0n;
    for (const v of this.vaults) { debt += v.debt; pendingBurn += v.pendingBurnDebt; pendingMint += v.pendingDebt; }
    if (debt !== this.globalDebt) out.push({ timeSeconds: now, code: 'GLOBAL_DEBT_MISMATCH', message: `sum vault debt ${debt} != global ${this.globalDebt}`, severity: 'accounting' });
    if (pendingBurn !== this.globalPendingBurnDebt) out.push({ timeSeconds: now, code: 'PENDING_BURN_MISMATCH', message: `sum pending burn ${pendingBurn} != global ${this.globalPendingBurnDebt}`, severity: 'accounting' });
    if (pendingMint !== this.globalPendingMintDebt) out.push({ timeSeconds: now, code: 'PENDING_MINT_MISMATCH', message: `sum pending mint ${pendingMint} != global ${this.globalPendingMintDebt}`, severity: 'accounting' });
    const supplyPlusReserved = this.wsxmrSupply + this.globalPendingBurnDebt;
    if (supplyPlusReserved !== this.globalDebt) {
      out.push({ timeSeconds: now, code: 'SUPPLY_DEBT_RECONCILIATION', message: `supply ${this.wsxmrSupply} + pending burns ${this.globalPendingBurnDebt} != debt ${this.globalDebt}`, severity: 'accounting' });
    }
    return out;
  }

  accountingReport(): Record<string, unknown> {
    return {
      wsxmrSupply: this.wsxmrSupply.toString(),
      globalDebt: this.globalDebt.toString(),
      globalPendingBurnDebt: this.globalPendingBurnDebt.toString(),
      globalPendingMintDebt: this.globalPendingMintDebt.toString(),
      badDebt: this.badDebt.toString(),
      ledger: this.ledger.snapshot(),
      capitalInjectionsRaw: Object.fromEntries([...this.ledger.injections.entries()].map(([k, v]) => [k, v.toString()])),
      burnsRaw: Object.fromEntries([...this.ledger.burns.entries()].map(([k, v]) => [k, v.toString()])),
      vaults: this.vaults.map(v => ({
        id: v.id,
        collateralAmount: v.collateralAmount.toString(),
        lockedCollateral: v.lockedCollateral.toString(),
        burnLockedCollateral: v.burnLockedCollateral.toString(),
        debt: v.debt.toString(),
        pendingDebt: v.pendingDebt.toString(),
        pendingBurnDebt: v.pendingBurnDebt.toString(),
        deployedCollateral: v.deployedCollateral.toString(),
        coLpShares: v.coLpShares.toString(),
        kickActive: v.kickActive,
        frozen: v.frozen,
      })),
    };
  }
}
