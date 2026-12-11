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
//   WATCH_ONLY=1              report only — never kick/bid/resolve (default: act)
//   BID_MIN_PROFIT_BPS        minimum profit margin above debt replacement cost (default 100 = 1%)
//   BID_REF_PRICE_RAW         optional fixed collateral-base-units per 1 wsXMR override
//   BID_ALLOW_UNPROFITABLE=1  bypass profitability guard (devnet rehearsals only)
//
import { Keypair, SystemProgram } from '@solana/web3.js';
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
import { WrapSynthClient, wsol } from '../../client/client.js';
import {
  accruePoolLocal,
  sampleWindowTwap,
  kickBacking,
  staticLiquidationThreshold,
} from '../../client/marketMath.js';
import { coLpPositionsForVault } from '../../client/accounts.js';
import {
  auctionPda,
  auctionBondEscrowPda,
  vaultCollateralEscrowPda,
  pendingReturnsPda,
} from '../../client/pdas.js';

const KICK_GRACE_S = 3_600;
const AUCTION_OPEN_DELAY_S = 1_800;
const HAIRCUT_FLOOR_BPS = 500n;
const HAIRCUT_START_BPS = 10_000n;
const BPS_DENOM = 10_000n;
const WSXMR_UNIT = 100_000_000n;
const WATCH_ONLY = process.env.WATCH_ONLY === '1';
const BID_MIN_PROFIT_BPS = BigInt(process.env.BID_MIN_PROFIT_BPS || 100);
const BID_ALLOW_UNPROFITABLE = process.env.BID_ALLOW_UNPROFITABLE === '1';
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
// sampleWindowJs delegates to the shared mirror of the fixed on-chain sampler
// (utils/market.rs). It prorates buckets by FILLED seconds — the M2 fix — never
// by nominal bucket width. `now` is the pool's (locally accrued) lastUpdate.
function sampleWindowJs(pool, windowSec) {
  const now = Number(pool.lastUpdate.toString());
  return sampleWindowTwap(pool, windowSec, now);
}

function endogenousLiquidationThreshold(rawPool) {
  // Mirror the on-chain read path: coverage evaluation accrues the pool at the
  // transaction clock before sampling, so emulate that accrual locally.
  const now = Math.floor(Date.now() / 1000);
  const pool = accruePoolLocal(rawPool, now);
  if (!BigInt(pool.oracleEnabled?.toString() || 0)) return null;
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

function phaseOf(auction, now) {
  if (!auction.active) return 'NONE';
  const kick = Number(auction.kickTime.toString());
  const end = Number(auction.auctionEnd.toString());
  const open = Number(auction.openTime?.toString?.() || 0);
  const opened = !!auction.auctionOpened && open > 0;
  if (now < kick + KICK_GRACE_S) return 'GRACE';
  if (!opened) return end > 0 && now >= end ? 'ENDED' : 'OPEN_DELAY';
  if (now < open + AUCTION_OPEN_DELAY_S) return 'OPEN_DELAY';
  if (now < end) return 'ACTIVE';
  return 'ENDED';
}

/** Ascending Dutch haircut X(t) matching on-chain current_x_bps_at(). */
function currentXBps(auction, now) {
  const open = Number(auction.openTime?.toString?.() || 0);
  if (!auction.auctionOpened || !open) return HAIRCUT_FLOOR_BPS;
  const start = open + AUCTION_OPEN_DELAY_S;
  const end = Number(auction.auctionEnd.toString());
  const duration = end - start;
  if (now <= start || duration <= 0) return HAIRCUT_FLOOR_BPS;
  const elapsed = now - start;
  if (elapsed >= duration) return HAIRCUT_START_BPS;
  const span = HAIRCUT_START_BPS - HAIRCUT_FLOOR_BPS;
  return HAIRCUT_FLOOR_BPS + (span * BigInt(elapsed)) / BigInt(duration);
}

let extPriceCache = null;
let extPriceAt = 0;
async function fetchExternalPricePerWsxmr() {
  if (process.env.BID_REF_PRICE_RAW) return BigInt(process.env.BID_REF_PRICE_RAW);
  if (extPriceCache && Date.now() - extPriceAt < 45_000) return extPriceCache;
  const fetchKraken = async (pair) => {
    const r = await fetch(`https://api.kraken.com/0/public/Ticker?pair=${pair}`, { signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    const k = Object.keys(j.result || {})[0];
    return k ? Number(j.result[k].c[0]) : 0;
  };
  const fetchCg = async (id) => {
    const r = await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${id}&vs_currencies=usd`, { signal: AbortSignal.timeout(8000) });
    return Number((await r.json())?.[id]?.usd || 0);
  };
  let xmrUsd = 0;
  for (const fn of [() => fetchKraken('XMRUSD'), () => fetchCg('monero')]) {
    try { xmrUsd = await fn(); if (xmrUsd > 0) break; } catch {}
  }
  if (!(xmrUsd > 0)) return null;
  let collUsd = Number(process.env.PEG_COLLATERAL_USD || 0);
  if (!(collUsd > 0)) {
    if (!c.isNativeWsol) {
      collUsd = 1;
    } else {
      for (const fn of [() => fetchKraken('SOLUSD'), () => fetchCg('solana')]) {
        try { collUsd = await fn(); if (collUsd > 0) break; } catch {}
      }
    }
  }
  if (!(collUsd > 0)) return null;
  const raw = BigInt(Math.round((xmrUsd / collUsd) * (10 ** c.collateralDecimals)));
  if (raw > 0n) {
    extPriceCache = raw;
    extPriceAt = Date.now();
    return raw;
  }
  return null;
}

/**
 * Evaluate whether bidding right now is profitable. Uses the conservative
 * maximum of on-chain pool spot, active TWAP max price, and external market
 * reference as the replacement cost of wsXMR so the keeper never burns wsXMR
 * at a loss while X(t) is still climbing from 5%.
 */
async function evaluateBidProfitability(auction, debt, pool, now) {
  const offered = BigInt(auction.offeredCollateral.toString());
  const xBps = currentXBps(auction, now);
  const payout = (offered * xBps) / BPS_DENOM;
  if (BID_ALLOW_UNPROFITABLE) {
    return { ok: true, xBps, payout, debtCost: 0n, minPayout: 0n, reason: 'override' };
  }
  let refPrice = 0n;
  if (pool) {
    const cr = BigInt(pool.collateralReserve?.toString() || 0);
    const wr = BigInt(pool.wsxmrReserve?.toString() || 0);
    if (cr > 0n && wr > 0n) {
      const spot = (cr * WSXMR_UNIT) / wr;
      if (spot > refPrice) refPrice = spot;
    }
    const risk = endogenousLiquidationThreshold(pool);
    if (risk) {
      const twapMax = (risk.mintThreshold * 100n) / 150n;
      if (twapMax > refPrice) refPrice = twapMax;
    }
  }
  const ext = await fetchExternalPricePerWsxmr().catch(() => null);
  if (ext && ext > refPrice) refPrice = ext;
  if (refPrice <= 0n) {
    return { ok: false, xBps, payout, debtCost: 0n, minPayout: 0n, reason: 'no reference price available' };
  }
  const debtCost = (debt * refPrice + WSXMR_UNIT - 1n) / WSXMR_UNIT;
  const minPayout = (debtCost * (BPS_DENOM + BID_MIN_PROFIT_BPS) + BPS_DENOM - 1n) / BPS_DENOM;
  return {
    ok: payout >= minPayout,
    xBps,
    payout,
    debtCost,
    minPayout,
    reason: payout >= minPayout ? 'profitable' : 'waiting for higher X(t)',
  };
}

// ── Auction preparation ──────────────────────────────────────────────────────
// open_auction (and ENDED resolve_kick) require active_burn_count == 0 and
// deployed_collateral == 0. Both unwind_co_lp and resolve_burn_for_auction are
// permissionless once a kick is active, so this keeper performs them. Token
// payouts need recipient ATAs that Anchor must deserialize — the keeper
// prepends idempotent ATA creation for any account that does not exist yet.

const collAta = (owner) =>
  getAssociatedTokenAddressSync(c.collateralMint, owner, true, TOKEN_PROGRAM_ID);
const wsxmrAta = (owner) =>
  getAssociatedTokenAddressSync(c.wsxmrMint, owner, true, TOKEN_2022_PROGRAM_ID);

async function ataCreations(needed) {
  // needed: [{ ata, owner, mint, programId }]
  const ixs = [];
  for (const n of needed) {
    const info = await c.conn.getAccountInfo(n.ata).catch(() => null);
    if (!info) {
      ixs.push(
        createAssociatedTokenAccountIdempotentInstruction(
          me.publicKey, n.ata, n.owner, n.mint, n.programId
        )
      );
    }
  }
  return ixs;
}

/** L1: a user can enable Token-2022 MemoTransfer on their canonical ATA.
 * Permissionless liquidation cannot add a memo to program-internal transfers,
 * so use a freshly created extension-free auxiliary token account owned by the
 * same user. The user retains full ownership; the keeper only funds rent. */
async function wsxmrIncomingDestination(owner) {
  const ata = wsxmrAta(owner);
  let memoRequired = false;
  try {
    const acc = await getAccount(c.conn, ata, undefined, TOKEN_2022_PROGRAM_ID);
    memoRequired = !!getMemoTransfer(acc)?.requireIncomingTransferMemos;
  } catch {}
  if (!memoRequired) {
    return {
      address: ata,
      pre: await ataCreations([
        { ata, owner, mint: c.wsxmrMint, programId: TOKEN_2022_PROGRAM_ID },
      ]),
      signers: [],
      note: 'ata',
    };
  }

  const account = Keypair.generate();
  const rent = await getMinimumBalanceForRentExemptAccount(c.conn);
  return {
    address: account.publicKey,
    pre: [
      SystemProgram.createAccount({
        fromPubkey: me.publicKey,
        newAccountPubkey: account.publicKey,
        lamports: rent,
        space: ACCOUNT_SIZE,
        programId: TOKEN_2022_PROGRAM_ID,
      }),
      createInitializeAccountInstruction(
        account.publicKey,
        c.wsxmrMint,
        owner,
        TOKEN_2022_PROGRAM_ID,
      ),
    ],
    signers: [account],
    note: 'memo-safe auxiliary account',
  };
}

async function scanPositionsForVault(vaultKey) {
  // GPA with the vault memcmp filter; keepers run on dedicated RPC infra.
  try {
    const raw = await c.conn.getProgramAccounts(c.programId, {
      filters: coLpPositionsForVault(vaultKey),
    });
    return raw.map(({ pubkey, account }) => ({
      pubkey,
      position: c.program.coder.accounts.decode('coLpPosition', account.data),
    }));
  } catch (e) {
    console.log(`    position scan failed: ${e.message?.slice(0, 100)}`);
    return [];
  }
}

async function unwindVaultPositions(vaultKey) {
  const positions = await scanPositionsForVault(vaultKey);
  const active = positions.filter(({ position: p }) => p.active);
  if (!active.length) return;
  console.log(`    unwinding ${active.length} co-LP position(s)`);
  for (const { pubkey, position: pos } of active) {
    try {
      const vaultAcc = await c.program.account.vault.fetch(vaultKey);
      const userCollAta = collAta(pos.user);
      const userWsxmrDest = await wsxmrIncomingDestination(pos.user);
      const userWsxmrAta = userWsxmrDest.address;
      const lpWsxmrAta = wsxmrAta(vaultAcc.lpAddress);
      const pre = [
        ...userWsxmrDest.pre,
        ...(await ataCreations([
          { ata: userCollAta, owner: pos.user, mint: c.collateralMint, programId: TOKEN_PROGRAM_ID },
          ...(pos.user.equals(vaultAcc.lpAddress) ? [] : [{ ata: lpWsxmrAta, owner: vaultAcc.lpAddress, mint: c.wsxmrMint, programId: TOKEN_2022_PROGRAM_ID }]),
        ])),
      ];
      const sig = await c.rpcIx(
        c.program.methods.unwindCoLp().accounts({
          caller: me.publicKey,
          vault: vaultKey,
          globalState: c.globalState,
          marketPool: c.marketPool,
          coLpPosition: pubkey,
          collateralMint: c.collateralMint,
          wsxmrMint: c.wsxmrMint,
          vaultCollateralEscrow: vaultCollateralEscrowPda(vaultKey, c.programId),
          marketCollateralVault: c.marketCollateralVault,
          marketWsxmrVault: c.marketWsxmrVault,
          userCollateralAta: userCollAta,
          userWsxmrAta,
          lpWsxmrAta: pos.user.equals(vaultAcc.lpAddress) ? null : lpWsxmrAta,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        }).preInstructions(pre),
        userWsxmrDest.signers
      );
      console.log(`    unwound position ${pubkey.toBase58().slice(0, 8)} (${userWsxmrDest.note}) — ${sig}`);
    } catch (e) {
      console.log(`    unwind_co_lp failed: ${e.message?.slice(0, 120)}`);
    }
  }
}

async function resolveVaultBurns(vaultKey, auction) {
  const activeStatuses = new Set(['requested', 'proposed', 'committed']);
  const burns = await c.scanBurnRequests(vaultKey, activeStatuses)
    .catch((e) => {
      console.log(`    burn scan failed: ${e.message?.slice(0, 100)}`);
      return [];
    });
  if (!burns.length) return;
  console.log(`    resolving ${burns.length} in-flight burn(s)`);
  for (const { pubkey, request } of burns) {
    try {
      const userWsxmrDest = await wsxmrIncomingDestination(request.user);
      const userWsxmrAta = userWsxmrDest.address;
      const pre = userWsxmrDest.pre;
      const sig = await c.rpcIx(
        c.program.methods.resolveBurnForAuction().accounts({
          caller: me.publicKey,
          vault: vaultKey,
          auction: auctionPda(vaultKey, c.programId),
          globalState: c.globalState,
          burnRequest: pubkey,
          userPendingReturns: pendingReturnsPda(request.user, c.programId),
          wsxmrMint: c.wsxmrMint,
          userWsxmrAta,
          collateralMint: c.collateralMint,
          vaultCollateralEscrow: vaultCollateralEscrowPda(vaultKey, c.programId),
          collateralEscrow: c.programCollateralVault,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        }).preInstructions(pre),
        userWsxmrDest.signers
      );
      console.log(`    resolved burn ${pubkey.toBase58().slice(0, 8)} (${userWsxmrDest.note}) — ${sig}`);
    } catch (e) {
      console.log(`    resolve_burn_for_auction failed: ${e.message?.slice(0, 120)}`);
    }
  }
}

/**
 * Drive a kicked vault toward auction-open (or resolution-ready) state:
 * unwind co-LP positions, resolve in-flight burns, then open the auction.
 * Returns the fresh vault account afterwards.
 */
async function prepareAuction(vaultKey, auction) {
  await unwindVaultPositions(vaultKey);
  // resolve_burn_for_auction requires phase != GRACE; callers only invoke the
  // burn leg past grace. Position unwinds are legal in any kick phase.
  if (auction && phaseOf(auction, Math.floor(Date.now() / 1000)) !== 'GRACE') {
    await resolveVaultBurns(vaultKey, auction);
  }
  return c.fetchRetry(() => c.program.account.vault.fetch(vaultKey));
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
    // Mirror the program's post-F1 kick obligations exactly: in-flight burn
    // debt remains fully counted, while its exact collateral lock is added back
    // to backing below. Engaged mint debt stays outside liquidation obligations
    // because mint settlement is separately collateralized by its key bond.
    const obligations = debt;
    const threshold = BigInt(v.thresholdLamportsPerWsxmr.toString());
    const free =
      BigInt(v.collateralAmount.toString()) -
      BigInt(v.lockedCollateral.toString());
    const needed = required(obligations, threshold);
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

      // Past grace the keeper is responsible for clearing the two blockers —
      // deployed co-LP collateral and in-flight burns — before open_auction or
      // resolve_kick can succeed. Both unwind_co_lp and resolve_burn_for_auction
      // are permissionless while a kick is active.
      if (phase !== 'GRACE' && phase !== 'NONE') {
        const fresh = await prepareAuction(vaultKey, auction);
        const burnsOpen = Number(fresh.activeBurnCount?.toString() || 0);
        const deployed = BigInt(fresh.deployedCollateral?.toString() || 0);

        if (!auction.auctionOpened && phase !== 'ENDED') {
          if (burnsOpen === 0 && deployed === 0n) {
            try {
              const sig = await c.rpcIx(
                c.program.methods.openAuction().accounts({
                  caller: me.publicKey,
                  vault: vaultKey,
                  auction: aucKey,
                }),
                []
              );
              console.log(`    OPENED auction — ${sig}`);
              auction.auctionOpened = true;
            } catch (e) {
              console.log(`    open_auction failed: ${e.message?.slice(0, 120)}`);
              continue;
            }
          } else {
            console.log(
              `    auction blocked: ${burnsOpen} burn(s), deployed ${deployed}`
            );
            continue;
          }
        }
      }

      if (phase === 'ENDED') {
        try {
          const sig = await c.rpcIx(
            c.program.methods.resolveKick().accounts({
              caller: me.publicKey,
              vault: vaultKey,
              auction: aucKey,
              collateralMint: c.collateralMint,
              kickerCollateralAta: getAssociatedTokenAddressSync(c.collateralMint, auction.kicker, true, TOKEN_PROGRAM_ID),
              kickerPendingReturns: c.pendingReturns(auction.kicker),
              programCollateralPool: c.programCollateralVault,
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

      // ACTIVE + opened: bid only when profitable AND our wsXMR covers full debt.
      if (debt === 0n) continue;
      let bidPool = null;
      try {
        bidPool = await c.fetchRetry(() => c.program.account.marketPool.fetch(c.marketPool));
      } catch {}
      const prof = await evaluateBidProfitability(auction, debt, bidPool, now);
      if (!prof.ok) {
        console.log(
          `    skip bid (${prof.reason}): X=${prof.xBps}bps payout=${prof.payout} < minPayout=${prof.minPayout} (debtCost=${prof.debtCost}, margin=${BID_MIN_PROFIT_BPS}bps)`
        );
        continue;
      }
      const ata = getAssociatedTokenAddressSync(
        c.wsxmrMint, me.publicKey, true, TOKEN_2022_PROGRAM_ID
      );
      const bal = await getAccount(c.conn, ata, undefined, TOKEN_2022_PROGRAM_ID)
        .then((a) => BigInt(a.amount.toString()))
        .catch(() => 0n);
      if (bal < debt) {
        console.log(`    active auction profitable at X=${prof.xBps}bps, need ${debt} wsXMR — have ${bal}`);
        continue;
      }
      try {
        const kickerCollAta = getAssociatedTokenAddressSync(c.collateralMint, auction.kicker, true, TOKEN_PROGRAM_ID);
        const bidderCollAta = getAssociatedTokenAddressSync(c.collateralMint, me.publicKey, true, TOKEN_PROGRAM_ID);
        const pre = await ataCreations([
          { ata: kickerCollAta, owner: auction.kicker, mint: c.collateralMint, programId: TOKEN_PROGRAM_ID },
          { ata: bidderCollAta, owner: me.publicKey, mint: c.collateralMint, programId: TOKEN_PROGRAM_ID },
        ]);
        const post = wsol.unwrapSolInstructions(me.publicKey, c.collateralMint);
        const sig = await c.rpcIx(
          c.program.methods.bid().accounts({
            bidder: me.publicKey,
            vault: vaultKey,
            auction: aucKey,
            collateralMint: c.collateralMint,
            kickerCollateralAta: kickerCollAta,
            kickerPendingReturns: c.pendingReturns(auction.kicker),
            programCollateralPool: c.programCollateralVault,
            bidderCollateralAta: bidderCollAta,
            bondEscrow,
            globalState: c.globalState,
            wsxmrMint: c.wsxmrMint,
            bidderWsxmrAta: ata,
            vaultCollateralEscrow: vaultEscrow,
            collateralTokenProgram: TOKEN_PROGRAM_ID,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
          }).preInstructions(pre).postInstructions(post),
          []
        );
        console.log(`    BID — cleared ${debt} debt at X=${prof.xBps}bps (payout ${prof.payout} >= min ${prof.minPayout}) — ${sig}`);
      } catch (e) {
        console.log(`    bid failed: ${e.message?.slice(0, 120)}`);
      }
      continue;
    }

    // ── Kickable? free < required(debt+pending) at declared threshold ────
    // Program rule: endogenous liquidation threshold when oracle active,
    // else the vault's own declared threshold (post-R8 fix).
    if (!v.active || v.frozen || debt === 0n) continue;
    let liqThreshold = staticLiquidationThreshold(threshold);
    let oracleNote = 'static-80pct';
    let oracleActive = false;
    let pool = null;
    try {
      pool = await c.fetchRetry(() =>
        c.program.account.marketPool.fetch(c.marketPool)
      );
      const risk = endogenousLiquidationThreshold(pool);
      if (risk) {
        liqThreshold = risk.liquidationThreshold;
        oracleNote = 'endogenous';
        oracleActive = true;
      }
    } catch {}
    // Shared M1/L2 mirror: inactive-or-floored-out oracle uses the fixed 70%
    // face haircut; only fully active endogenous mode uses conservative TWAP.
    const backing = pool ? kickBacking(pool, v, now, oracleActive) : free;
    const neededLiq = required(obligations, liqThreshold);
    if (backing >= neededLiq) continue;
    console.log(`    undercovered at ${oracleNote} terms: backing ${backing} < required ${neededLiq}`);
    const ownVault = c.vaultPda(me.publicKey).toBase58();
    const excluded = new Set((process.env.LIQUIDATOR_EXCLUDE_VAULTS || ownVault)
      .split(',').map((x) => x.trim()).filter(Boolean));
    excluded.add(ownVault);
    if (excluded.has(vaultKey.toBase58())) {
      console.error(`    CRITICAL: own/excluded vault is undercovered — not kicking it here; LP kick-defence/auto-cure must act`);
      continue;
    }
    try {
      const kickerCollAta = getAssociatedTokenAddressSync(c.collateralMint, me.publicKey, true, TOKEN_PROGRAM_ID);
      const totalBackingNominal = free + BigInt(v.deployedCollateral?.toString() || 0);
      const bondFloor = c.isNativeWsol ? 50_000_000n : 5_000_000n;
      const calcBond = (totalBackingNominal * 200n) / BPS_DENOM;
      const bondNeeded = calcBond > bondFloor ? calcBond : bondFloor;
      const existingWsol = c.isNativeWsol
        ? await getAccount(c.conn, kickerCollAta, undefined, TOKEN_PROGRAM_ID).then((a) => BigInt(a.amount.toString())).catch(() => 0n)
        : 0n;
      const pre = c.isNativeWsol
        ? wsol.wrapSolInstructions(me.publicKey, bondNeeded, c.collateralMint, existingWsol)
        : [];
      const sig = await c.rpcIx(
        c.program.methods.kick().accounts({
          kicker: me.publicKey,
          vault: vaultKey,
          auction: aucKey,
          collateralMint: c.collateralMint,
          kickerCollateralAta: kickerCollAta,
          kickerPendingReturns: c.pendingReturns(me.publicKey),
          bondEscrow: auctionBondEscrowPda(vaultKey, c.programId),
          globalState: c.globalState,
          marketPool: c.marketPool,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        }).preInstructions(pre),
        []
      );
      console.log(`    KICKED (${oracleNote}, bond ${bondNeeded}) — ${sig}`);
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
