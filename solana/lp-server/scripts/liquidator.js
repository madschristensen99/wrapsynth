// liquidator.js — permissionless kick/auction watcher.
//
// A vault is kickable when its risk-adjusted backing cannot cover
// debt+pendingDebt at the active endogenous liquidation threshold or, when the
// oracle is inactive, its OWN declared threshold —
// the same coverage check the program enforces at mint time. The kick posts
// a bond and opens the grace window; the auction itself is the solvency test.
//
//   node scripts/liquidator.js            # single pass
//   node scripts/liquidator.js --loop 60  # every 60s
//
// Phases (unix seconds):
//   GRACE      kick_time .. +KICK_GRACE          — LP can still rescue
//   OPEN_DELAY .. +AUCTION_OPEN_DELAY            — settle in-flight burns, open
//   ACTIVE     .. auction_end                    — bid() clears FULL debt for
//                                                X(t)% of offered collateral
//   ENDED      ..                                — resolve_kick → freeze
//
// Env:
//   WATCH_ONLY=1   report only — never kick/bid/resolve (default: act)
//
import { SystemProgram } from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  getAccount,
} from '@solana/spl-token';
import { WrapSynthClient } from '../../client/client.js';
import {
  auctionPda,
  auctionBondEscrowPda,
  vaultCollateralEscrowPda,
} from '../../client/pdas.js';

const KICK_GRACE_S = 3_600;
const AUCTION_OPEN_DELAY_S = 1_800;
const WATCH_ONLY = process.env.WATCH_ONLY === '1';
const LOOP_S = process.argv.includes('--loop')
  ? Number(process.argv[process.argv.indexOf('--loop') + 1] || 60)
  : null;

const c = WrapSynthClient.fromDevnet(
  process.env.LP_KEYPAIR || process.env.HOME + '/.config/solana/id.json'
);
const me = c.payer;

/** collateral base units required to cover `wsxmr` at the given threshold. */
const required = (wsxmr, threshold) =>
  (BigInt(wsxmr) * BigInt(threshold)) / 10n ** 8n;

const Q64 = 1n << 64n;
function sampleWindowJs(pool, windowSec) {
  const width = Number(pool.bucketWidth.toString());
  const now = Number(pool.lastUpdate.toString());
  if (!windowSec || width <= 0) return [0n, 0n];
  if (now < Number(pool.createdAt.toString()) + windowSec) return [0n, 0n];
  const target = now - windowSec;
  let priceInt = 0n, invInt = 0n;
  for (const b of pool.buckets) {
    const idx = Number(b.index.toString());
    if (idx <= 0) continue;
    const start = idx * width, end = start + width;
    const os = Math.max(start, target), oe = Math.min(end, now);
    if (oe <= os) continue;
    const overlap = BigInt(oe - os), w = BigInt(width);
    priceInt += (BigInt(b.priceIntegral.toString()) * overlap) / w;
    invInt += (BigInt(b.inverseLiquidityIntegralQ64.toString()) * overlap) / w;
  }
  if (priceInt === 0n || invInt === 0n) return [0n, 0n];
  return [priceInt / BigInt(windowSec), (BigInt(windowSec) * Q64) / invInt];
}

function endogenousLiquidationThreshold(pool) {
  const windows = pool.twapWindows.map((w) => Number(w.toString()));
  const samples = windows.map((w) => sampleWindowJs(pool, w));
  if (samples.some(([p, l]) => p === 0n || l === 0n)) return null;
  let minLiq = samples.map(([, l]) => l).reduce((a, b) => (a < b ? a : b));
  const shares = BigInt(pool.totalShares.toString());
  if (shares < minLiq) minLiq = shares;
  if (minLiq < BigInt(pool.minLiquidity.toString()) || minLiq < 1000n) return null;
  // Match the on-chain circularity guard: activation requires at least 5% of
  // total shares in risk-weighted external credit.
  const externalCredit = BigInt(pool.externalColpCredit?.toString() || 0);
  if (externalCredit * 10_000n < shares * 500n) return null;
  const prices = samples.map(([p]) => p);
  const minPrice = prices.reduce((a, b) => (a < b ? a : b));
  const maxPrice = prices.reduce((a, b) => (a > b ? a : b));
  if (BigInt(pool.minDepthValue.toString()) > 0n) {
    const wVal = (BigInt(pool.wsxmrReserve.toString()) * minPrice) / 10n ** 8n;
    const depth = BigInt(pool.collateralReserve.toString()) + wVal;
    if (depth < BigInt(pool.minDepthValue.toString())) return null;
  }
  return {
    liquidationThreshold: (minPrice * 120n) / 100n,
    mintThreshold: (maxPrice * 150n + 99n) / 100n,
  };
}

function conservativeDeployedBacking(pool, vault) {
  const shares = BigInt(pool.totalShares?.toString() || 0);
  const vaultShares = BigInt(vault.coLpShares?.toString() || 0);
  if (!shares || !vaultShares) return 0n;
  const reserve = BigInt(pool.collateralReserve?.toString() || 0);
  const unclaimedFees = BigInt(pool.collateralFeesUnclaimed?.toString() || 0);
  const principalReserve = reserve > unclaimedFees ? reserve - unclaimedFees : 0n;
  const currentLeg = principalReserve * vaultShares / shares;
  const face = BigInt(vault.deployedCollateral?.toString() || 0);
  const conservativeLeg = currentLeg < face ? currentLeg : face;
  return conservativeLeg * 7_000n / 10_000n;
}

function phaseOf(auction, now) {
  if (!auction.active) return 'NONE';
  const kick = Number(auction.kickTime.toString());
  const end = Number(auction.auctionEnd.toString());
  if (now < kick + KICK_GRACE_S) return 'GRACE';
  if (now < kick + KICK_GRACE_S + AUCTION_OPEN_DELAY_S) return 'OPEN_DELAY';
  if (now < end) return 'ACTIVE';
  return 'ENDED';
}

async function pass() {
  const gs = await c.fetchRetry(() =>
    c.program.account.globalState.fetch(c.globalState)
  );
  const debtIndex = BigInt(gs.globalDebtIndex.toString());
  const now = Math.floor(Date.now() / 1000);

  const vaults = await c.fetchRetry(() => c.program.account.vault.all());
  console.log(`scanning ${vaults.length} vault(s) | debtIndex ${debtIndex}`);

  for (const { publicKey: vaultKey, account: v } of vaults) {
    const debt =
      (BigInt(v.normalizedDebt.toString()) * debtIndex) / 10n ** 18n;
    const pending = BigInt(v.pendingDebt.toString());
    const threshold = BigInt(v.thresholdLamportsPerWsxmr.toString());
    const free =
      BigInt(v.collateralAmount.toString()) -
      BigInt(v.lockedCollateral.toString());
    const needed = required(debt + pending, threshold);
    const tag = vaultKey.toBase58().slice(0, 8);
    console.log(
      `  vault ${tag} (lp ${v.lpAddress.toBase58().slice(0, 8)}): ` +
        `debt ${debt} free ${free} needed ${needed} ` +
        `kick=${v.kickActive} frozen=${v.frozen}`
    );
    if (WATCH_ONLY) continue;

    // ── Active auction on this vault? ────────────────────────────────────
    const aucKey = auctionPda(vaultKey, c.programId);
    if (v.kickActive) {
      const auction = await c.fetchRetry(() =>
        c.program.account.auction.fetch(aucKey)
      );
      const phase = phaseOf(auction, now);
      console.log(`    auction phase: ${phase}`);
      const bondEscrow = auctionBondEscrowPda(vaultKey, c.programId);
      const vaultEscrow = vaultCollateralEscrowPda(vaultKey, c.programId);

      if (phase === 'ENDED') {
        try {
          const sig = await c.rpcIx(
            c.program.methods.resolveKick().accounts({
              caller: me.publicKey,
              vault: vaultKey,
              auction: aucKey,
              collateralMint: c.collateralMint,
              kickerCollateralAta: getAssociatedTokenAddressSync(c.collateralMint, auction.kicker, true, TOKEN_PROGRAM_ID),
              bondEscrow,
              vaultCollateralEscrow: vaultEscrow,
              globalState: c.globalState,
              collateralTokenProgram: TOKEN_PROGRAM_ID,
            }),
            []
          );
          console.log(`    resolved kick → frozen — ${sig}`);
        } catch (e) {
          console.log(`    resolve_kick failed: ${e.message?.slice(0, 120)}`);
        }
        continue;
      }

      if (phase !== 'ACTIVE' || !auction.auctionOpened) continue;

      // ACTIVE + opened: bid if our wsXMR covers the full debt.
      if (debt === 0n) continue;
      const ata = getAssociatedTokenAddressSync(
        c.wsxmrMint, me.publicKey, true, TOKEN_2022_PROGRAM_ID
      );
      const bal = await getAccount(c.conn, ata, undefined, TOKEN_2022_PROGRAM_ID)
        .then((a) => BigInt(a.amount.toString()))
        .catch(() => 0n);
      if (bal < debt) {
        console.log(`    active auction, need ${debt} wsXMR — have ${bal}`);
        continue;
      }
      try {
        const sig = await c.rpcIx(
          c.program.methods.bid().accounts({
            bidder: me.publicKey,
            vault: vaultKey,
            auction: aucKey,
            collateralMint: c.collateralMint,
            kickerCollateralAta: getAssociatedTokenAddressSync(c.collateralMint, auction.kicker, true, TOKEN_PROGRAM_ID),
            bidderCollateralAta: getAssociatedTokenAddressSync(c.collateralMint, me.publicKey, true, TOKEN_PROGRAM_ID),
            bondEscrow,
            globalState: c.globalState,
            wsxmrMint: c.wsxmrMint,
            bidderWsxmrAta: ata,
            vaultCollateralEscrow: vaultEscrow,
            collateralTokenProgram: TOKEN_PROGRAM_ID,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
          }),
          []
        );
        console.log(`    BID — cleared ${debt} debt — ${sig}`);
      } catch (e) {
        console.log(`    bid failed: ${e.message?.slice(0, 120)}`);
      }
      continue;
    }

    // ── Kickable? free < required(debt+pending) at declared threshold ────
    // Program rule: endogenous liquidation threshold when oracle active,
    // else the vault's own declared threshold (post-R8 fix).
    if (!v.active || v.frozen || debt === 0n) continue;
    let liqThreshold = threshold;
    let oracleNote = 'static';
    let pool = null;
    try {
      pool = await c.fetchRetry(() =>
        c.program.account.marketPool.fetch(c.marketPool)
      );
      const risk = endogenousLiquidationThreshold(pool);
      if (risk) {
        liqThreshold = risk.liquidationThreshold;
        oracleNote = 'endogenous';
      }
    } catch {}
    const deployedRisk = pool ? conservativeDeployedBacking(pool, v) : 0n;
    const backing = free + deployedRisk;
    const neededLiq = required(debt + pending, liqThreshold);
    if (backing >= neededLiq) continue;
    console.log(`    undercovered at ${oracleNote} terms: backing ${backing} < required ${neededLiq}`);
    try {
      const sig = await c.rpcIx(
        c.program.methods.kick().accounts({
          kicker: me.publicKey,
          vault: vaultKey,
          auction: aucKey,
          collateralMint: c.collateralMint,
          kickerCollateralAta: getAssociatedTokenAddressSync(c.collateralMint, me.publicKey, true, TOKEN_PROGRAM_ID),
          bondEscrow: auctionBondEscrowPda(vaultKey, c.programId),
          globalState: c.globalState,
          marketPool: c.marketPool,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        }),
        []
      );
      console.log(`    KICKED (undercovered at own threshold) — ${sig}`);
    } catch (e) {
      console.log(`    kick failed: ${e.message?.slice(0, 120)}`);
    }
  }
}

if (LOOP_S) {
  console.log(`watcher loop every ${LOOP_S}s`);
  setInterval(
    () => pass().catch((e) => console.error('[watcher]', e.message)),
    LOOP_S * 1000
  );
}
pass().catch((e) => {
  console.error('[watcher]', e.message ?? e);
  if (!LOOP_S) process.exit(1);
});
