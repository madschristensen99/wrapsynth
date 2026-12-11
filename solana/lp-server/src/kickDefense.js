// kickDefense.js — LP-side liquidation defence.
//
// The program deliberately makes kicks permissionless. This keeper is the LP's
// automated response path: detect our own vault in GRACE, restore coverage with
// a margin, and page the operator while doing so. It never kicks vaults — that
// is the liquidator's job — and it uses the same backing math as the program.

import { ComputeBudgetProgram, Keypair, SystemProgram } from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  getAccount,
  createAssociatedTokenAccountIdempotentInstruction,
  createInitializeAccountInstruction,
  getMemoTransfer,
  getMinimumBalanceForRentExemptAccount,
  ACCOUNT_SIZE,
} from '@solana/spl-token';
import BN from 'bn.js';
import { wsol } from '../../client/client.js';
import {
  accruePoolLocal,
  kickBacking,
  sampleWindowTwap,
  staticLiquidationThreshold,
} from '../../client/marketMath.js';
import { coLpPositionsForVault } from '../../client/accounts.js';
import {
  auctionPda,
  auctionBondEscrowPda,
  vaultCollateralEscrowPda,
  pendingReturnsPda,
} from '../../client/pdas.js';
import { cfg } from './config.js';
import { Alerter } from './alerts.js';

const CU = (u) => ComputeBudgetProgram.setComputeUnitLimit({ units: u });
const BPS = 10_000n;
const DEBT_INDEX_PRECISION = 10n ** 18n;
const KICK_GRACE_S = Number(process.env.KICK_GRACE_S || 3_600);
const CURE_MARGIN_BPS = BigInt(process.env.KICK_DEFENSE_MARGIN_BPS || 200); // +2%

const collAta = (c, owner) =>
  getAssociatedTokenAddressSync(c.collateralMint, owner, true, TOKEN_PROGRAM_ID);
const wsxmrAta = (c, owner) =>
  getAssociatedTokenAddressSync(c.wsxmrMint, owner, true, TOKEN_2022_PROGRAM_ID);

function actualDebt(vault, debtIndex) {
  return BigInt(vault.normalizedDebt.toString()) * debtIndex / DEBT_INDEX_PRECISION;
}

function required(wsxmrDebt, threshold) {
  return BigInt(wsxmrDebt) * BigInt(threshold) / 100_000_000n;
}

function sampleWindowJs(pool, windowSec, now) {
  return sampleWindowTwap(pool, windowSec, now);
}

function endogenousRisk(rawPool, now) {
  const pool = accruePoolLocal(rawPool, now);
  if (!BigInt(pool.oracleEnabled?.toString() || 0)) return null;
  const windows = pool.twapWindows.map((w) => Number(w.toString()));
  const samples = windows.map((w) => sampleWindowJs(pool, w, now));
  if (samples.some(([p, l]) => p === 0n || l === 0n)) return null;
  let minLiq = samples.map(([, l]) => l).reduce((a, b) => (a < b ? a : b));
  const shares = BigInt(pool.totalShares.toString());
  if (shares < minLiq) minLiq = shares;
  if (minLiq < BigInt(pool.minLiquidity.toString()) || minLiq < 1000n) return null;
  const externalCredit = BigInt(pool.externalColpCredit?.toString() || 0);
  if (externalCredit * 10_000n < shares * 500n) return null;
  const prices = samples.map(([p]) => p);
  const minPrice = prices.reduce((a, b) => (a < b ? a : b));
  const maxPrice = prices.reduce((a, b) => (a > b ? a : b));
  if (BigInt(pool.minDepthValue.toString()) > 0n) {
    const wVal = BigInt(pool.wsxmrReserve.toString()) * minPrice / 100_000_000n;
    const depth = BigInt(pool.collateralReserve.toString()) + wVal;
    if (depth < BigInt(pool.minDepthValue.toString())) return null;
  }
  return {
    liquidationThreshold: minPrice * 120n / 100n,
    mintThreshold: (maxPrice * 150n + 99n) / 100n,
  };
}


/** L1 memo-safe wsXMR destination, mirroring liquidator.js. A user-controlled
 * Token-2022 account can require memos on incoming transfers, which the
 * program's permissionless unwind cannot supply; use a fresh extension-free
 * account owned by the same user instead of their canonical ATA. */
async function memoSafeWsxmrDestination(client, owner) {
  const ata = wsxmrAta(client, owner);
  let memoRequired = false;
  try {
    const acc = await getAccount(client.conn, ata, undefined, TOKEN_2022_PROGRAM_ID);
    memoRequired = !!getMemoTransfer(acc)?.requireIncomingTransferMemos;
  } catch {}
  if (!memoRequired) return { address: ata, pre: [], signers: [] };
  const account = Keypair.generate();
  const rent = await getMinimumBalanceForRentExemptAccount(client.conn);
  return {
    address: account.publicKey,
    pre: [
      SystemProgram.createAccount({
        fromPubkey: client.payer.publicKey,
        newAccountPubkey: account.publicKey,
        lamports: rent,
        space: ACCOUNT_SIZE,
        programId: TOKEN_2022_PROGRAM_ID,
      }),
      createInitializeAccountInstruction(
        account.publicKey,
        client.wsxmrMint,
        owner,
        TOKEN_2022_PROGRAM_ID,
      ),
    ],
    signers: [account],
  };
}

export class KickDefense {
  constructor({ client, vault, log = console.log }) {
    this.client = client;
    this.vault = vault;
    this.log = log;
    this.alerter = new Alerter({
      log,
      webhookUrl: cfg.alertWebhookUrl,
      repeatMs: cfg.alertRepeatMs,
    });
    this.lastCureAttemptAt = 0;
  }

  async scanPositions() {
    const raw = await this.client.conn.getProgramAccounts(this.client.programId, {
      filters: coLpPositionsForVault(this.vault),
    });
    return raw.map(({ pubkey, account }) => ({
      pubkey,
      position: this.client.program.coder.accounts.decode('coLpPosition', account.data),
    })).filter(({ position }) => position.active);
  }

  async unwindPositions() {
    const positions = await this.scanPositions().catch(() => []);
    for (const { pubkey, position } of positions) {
      try {
        const v = await this.client.fetchRetry(() => this.client.program.account.vault.fetch(this.vault));
        const userCollAta = collAta(this.client, position.user);
        const userWsxmrDest = await memoSafeWsxmrDestination(this.client, position.user);
        const userWsxmrAta = userWsxmrDest.address;
        const lpWsxmrAta = wsxmrAta(this.client, v.lpAddress);
        const atas = [userCollAta, userWsxmrAta, lpWsxmrAta];
        const owners = [position.user, position.user, v.lpAddress];
        const mints = [this.client.collateralMint, this.client.wsxmrMint, this.client.wsxmrMint];
        const programs = [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, TOKEN_2022_PROGRAM_ID];
        const pre = [...userWsxmrDest.pre];
        for (let i = 0; i < atas.length; i++) {
          if (userWsxmrDest.signers.length && i === 1) continue;
          if (!(await this.client.conn.getAccountInfo(atas[i]).catch(() => null))) {
            pre.push(createAssociatedTokenAccountIdempotentInstruction(
              this.client.payer.publicKey, atas[i], owners[i], mints[i], programs[i]
            ));
          }
        }
        const sig = await this.client.rpcIx(
          this.client.program.methods.unwindCoLp().accounts({
            caller: this.client.payer.publicKey,
            vault: this.vault,
            globalState: this.client.globalState,
            marketPool: this.client.marketPool,
            coLpPosition: pubkey,
            collateralMint: this.client.collateralMint,
            wsxmrMint: this.client.wsxmrMint,
            vaultCollateralEscrow: vaultCollateralEscrowPda(this.vault, this.client.programId),
            marketCollateralVault: this.client.marketCollateralVault,
            marketWsxmrVault: this.client.marketWsxmrVault,
            userCollateralAta: userCollAta,
            userWsxmrAta,
            lpWsxmrAta: position.user.equals(v.lpAddress) ? null : lpWsxmrAta,
            collateralTokenProgram: TOKEN_PROGRAM_ID,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
          }).preInstructions(pre),
          userWsxmrDest.signers
        );
        this.log(`[kick-defense] unwound co-LP position ${pubkey.toBase58().slice(0, 8)} — ${sig}`);
      } catch (e) {
        this.log(`[kick-defense] co-LP unwind failed for ${pubkey.toBase58().slice(0, 8)}: ${e.message?.slice(0, 160)}`);
      }
    }
  }

  async depositCure(amount, auction) {
    const lp = this.client.payer;
    const lpCollAta = collAta(this.client, lp.publicKey);
    const existingWsol = this.client.isNativeWsol
      ? await getAccount(this.client.conn, lpCollAta, undefined, TOKEN_PROGRAM_ID)
          .then((a) => BigInt(a.amount.toString())).catch(() => 0n)
      : 0n;
    const pre = [CU(250_000)];
    if (this.client.isNativeWsol) {
      pre.push(...wsol.wrapSolInstructions(lp.publicKey, amount, this.client.collateralMint, existingWsol));
    }
    const auctionKey = auctionPda(this.vault, this.client.programId);
    const sig = await this.client.rpcIx(
      this.client.program.methods.depositCollateral(new BN(amount.toString())).accounts({
        lp: lp.publicKey,
        vault: this.vault,
        globalState: this.client.globalState,
        marketPool: this.client.marketPool,
        collateralMint: this.client.collateralMint,
        lpCollateralAta: lpCollAta,
        vaultCollateralEscrow: this.client.vaultCollateralEscrow(this.vault),
        auction: auction ? auctionKey : null,
        bondEscrow: auction ? auctionBondEscrowPda(this.vault, this.client.programId) : null,
        kickerPendingReturns: auction ? pendingReturnsPda(auction.kicker, this.client.programId) : null,
        programCollateralPool: auction ? this.client.programCollateralVault : null,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
      }).preInstructions(pre),
      []
    );
    this.log(`[kick-defense] cure deposit ${amount} raw collateral — ${sig}`);
    return sig;
  }

  async tick() {
    const now = Math.floor(Date.now() / 1000);
    const [vault, pool, global] = await Promise.all([
      this.client.fetchRetry(() => this.client.program.account.vault.fetch(this.vault)),
      this.client.fetchRetry(() => this.client.program.account.marketPool.fetch(this.client.marketPool)),
      this.client.fetchRetry(() => this.client.program.account.globalState.fetch(this.client.globalState)),
    ]);
    const debt = actualDebt(vault, BigInt(global.globalDebtIndex.toString()));
    if (!vault.active || vault.frozen || debt === 0n) return;

    const risk = endogenousRisk(pool, now);
    const backing = kickBacking(pool, vault, now, !!risk);
    const declared = BigInt(vault.thresholdLamportsPerWsxmr.toString());
    const declaredNeed = required(debt, declared);
    if (declaredNeed > 0n && backing * 100n < declaredNeed * 110n) {
      await this.alerter.alert(
        `vault-low-coverage:${this.vault.toBase58()}`,
        `WARNING: LP vault coverage is below 110% of declared terms (backing ${backing}, required ${declaredNeed})`,
        { vault: this.vault.toBase58(), backing: backing.toString(), required: declaredNeed.toString() }
      );
    }
    const staticNeed = required(debt, staticLiquidationThreshold(declared));
    if (staticNeed > 0n && backing < staticNeed * 110n / 100n) {
      await this.alerter.alert(
        `vault-near-kick:${this.vault.toBase58()}`,
        `CRITICAL: LP vault is within 10% of the static kick bar (backing ${backing}, static-kick requirement ${staticNeed})`,
        { vault: this.vault.toBase58(), backing: backing.toString(), staticNeed: staticNeed.toString() }
      );
    }

    if (!vault.kickActive) return;
    const auctionKey = auctionPda(this.vault, this.client.programId);
    const auction = await this.client.fetchRetry(() =>
      this.client.program.account.auction.fetch(auctionKey)
    ).catch(() => null);
    if (!auction?.active) return;
    const kickTime = Number(auction.kickTime.toString());
    const graceEnds = kickTime + KICK_GRACE_S;
    if (now >= graceEnds) return;
    const remaining = graceEnds - now;

    // Page immediately and at the T-30/T-10 minute boundaries. The alerter's
    // stable keys keep repeat cadence bounded even when the crank ticks often.
    for (const [boundary, label] of [[1800, '30min'], [600, '10min']]) {
      if (remaining <= boundary) {
        await this.alerter.alert(
          `kick-grace-${label}:${this.vault.toBase58()}:${kickTime}`,
          `CRITICAL: LP vault is kicked; grace ends in ${remaining}s — auto-cure is running`,
          { vault: this.vault.toBase58(), graceEnds, remaining }
        );
      }
    }
    await this.alerter.alert(
      `kick-active:${this.vault.toBase58()}:${kickTime}`,
      `CRITICAL: LP vault is kicked; auto-cure started with ${remaining}s of grace remaining`,
      { vault: this.vault.toBase58(), graceEnds, remaining }
    );

    if (Date.now() - this.lastCureAttemptAt < 20_000) return;
    this.lastCureAttemptAt = Date.now();

    const cureThreshold = risk ? risk.mintThreshold : declared;
    const need = required(debt, cureThreshold);
    const target = need * (BPS + CURE_MARGIN_BPS) / BPS;
    if (backing >= target) {
      // Coverage is restored economically, but send a one-lamport deposit so the
      // program executes its cure check and refunds the kicker bond.
      await this.depositCure(1n, auction).catch((e) =>
        this.log(`[kick-defense] final cure trigger failed: ${e.message?.slice(0, 160)}`));
      return;
    }

    let deficit = target - backing;
    this.log(`[kick-defense] cure deficit ${deficit} raw collateral (backing ${backing}, target ${target})`);
    try {
      await this.depositCure(deficit, auction);
    } catch (e) {
      this.log(`[kick-defense] direct cure deposit failed: ${e.message?.slice(0, 180)} — trying co-LP unwind`);
      await this.unwindPositions();
      const freshVault = await this.client.fetchRetry(() => this.client.program.account.vault.fetch(this.vault));
      const freshBacking = kickBacking(pool, freshVault, now, !!risk);
      const freshDebt = actualDebt(freshVault, BigInt(global.globalDebtIndex.toString()));
      const freshNeed = required(freshDebt, cureThreshold) * (BPS + CURE_MARGIN_BPS) / BPS;
      deficit = freshNeed > freshBacking ? freshNeed - freshBacking : 1n;
      await this.depositCure(deficit, auction).catch((err) => {
        this.log(`[kick-defense] cure after unwind failed: ${err.message?.slice(0, 180)}`);
      });
    }

    const after = await this.client.fetchRetry(() => this.client.program.account.vault.fetch(this.vault)).catch(() => null);
    if (after && !after.kickActive) {
      this.log('[kick-defense] kick cured — bond refund path executed');
    }
  }
}
