import * as ethers from 'ethers';

/**
 * Bonded-kick liquidation auction watcher + optional seeded bidder.
 *
 * Endogenous-CDP liquidation: when the pool risk engine is active, kick() is
 * objectively gated by multi-window market-priced coverage. In fallback mode a
 * bonded permissionless challenge remains. The LP gets a grace window to
 * cancel — but only if the action leaves the vault covered at the effective
 * threshold afterwards. Then the auction
 * opens with a Dutch haircut decaying 100% -> 5%. A no-bid
 * auction freezes the vault until reauction/backstop.
 *
 * Behavior:
 *  - Tracks KickStarted/ReauctionStarted for every vault on this deployment.
 *  - Own vault: logs the grace deadline; with KICK_AUTOCANCEL=true cancels the
 *    kick ourselves. Grace cancels are coverage-gated on-chain: the kick only
 *    clears if the vault is covered at its declared threshold AFTER the action.
 *    Covered vaults take the cheap path (repayDebt(1) or a dust depositCollateral);
 *    under-covered vaults get a sized top-up deposit or wsXMR repay that restores
 *    coverage. Either way the kicker's bond is credited to vault equity.
 *  - Seeded bidder (SEEDED_BIDDER=true): bids on ACTIVE auctions while the
 *    haircut X(t) >= SEEDED_BIDDER_MIN_X_BPS (default 7000 = 70% of offered
 *    collateral). Bidding burns the vault's full debt in wsXMR, so the bid is
 *    skipped when our wsXMR balance can't cover it. Infrastructure, not
 *    consensus — the protocol never trusts this bot's "price".
 *
 * Env:
 *   KICK_WATCH=0               disable watcher (default: enabled)
 *   KICK_WATCH_POLL_MS=30000   poll interval
 *   KICK_AUTOCANCEL=true       auto-cancel kicks on our own vault during grace
 *   KICK_DEPOSIT_RAW=10000     raw collateral units deposited when no wsXMR
 *   SEEDED_BIDDER=true         bid on auctions for liveness
 *   SEEDED_BIDDER_MIN_X_BPS=7000  never bid below this haircut floor
 *
 * ctx = { key, provider, wallet, hub, hubAddress, nonce (createNonceManager),
 *         deployment, logChunkSize }
 */
export function createKickWatcher(ctx) {
  const CHAIN = ctx.key;
  const LTAG = `[${CHAIN}][Kick]`;
  const provider = ctx.provider;
  const wallet = ctx.wallet;
  const hub = ctx.hub;
  const LOG_QUERY_CHUNK = ctx.logChunkSize || 900;
  const getNextNonce = () => ctx.nonce.getNextNonce();
  const resetNonceCache = () => ctx.nonce.resetNonceCache();

  // ─── Config ─────────────────────────────────────────────────────────────
  const ENABLED = (process.env.KICK_WATCH || '1') !== '0';
  const POLL_MS = parseInt(process.env.KICK_WATCH_POLL_MS || '30000', 10);
  const AUTOCANCEL = (process.env.KICK_AUTOCANCEL || 'false').toLowerCase() === 'true';
  const DEPOSIT_RAW = BigInt(process.env.KICK_DEPOSIT_RAW || '10000');
  const SEEDED = (process.env.SEEDED_BIDDER || 'false').toLowerCase() === 'true';
  const MIN_X_BPS = BigInt(process.env.SEEDED_BIDDER_MIN_X_BPS || '7000');

  const PHASE_NAMES = ['GRACE', 'OPEN_DELAY', 'ACTIVE', 'ENDED'];

  // Token contracts resolved lazily on first need.
  let wsxmr = null;
  let collateral = null;
  const ERC20_ABI = [
    'function balanceOf(address) view returns (uint256)',
    'function allowance(address owner, address spender) view returns (uint256)',
    'function approve(address spender, uint256 amount) returns (bool)',
    'function decimals() view returns (uint8)',
  ];
  async function wsxmrToken() {
    if (!wsxmr) {
      const addr = (ctx.deployment.contracts && (ctx.deployment.contracts.wsXMR || ctx.deployment.contracts.wsXmrToken))
        || ctx.deployment.wsXMR || await hub.wsxmrToken();
      wsxmr = new ethers.Contract(addr, ERC20_ABI, wallet);
    }
    return wsxmr;
  }
  async function collateralToken() {
    if (!collateral) {
      const addr = (ctx.deployment.contracts && ctx.deployment.contracts.collateral)
        || ctx.deployment.collateral || await hub.collateralToken();
      collateral = new ethers.Contract(addr, ERC20_ABI, wallet);
    }
    return collateral;
  }

  // vault(lowercase) -> { kicker, auctionEnd, cancelAttempted, bidAttempted }
  const watched = new Map();
  let lastCheckedBlock = 0;
  let busy = false;

  const LOG_DELAY_MS = 150;
  async function queryFilterChunked(filter, fromBlock, toBlock) {
    const events = [];
    for (let start = fromBlock; start <= toBlock; start += LOG_QUERY_CHUNK) {
      const end = Math.min(start + LOG_QUERY_CHUNK - 1, toBlock);
      let retries = 5;
      while (true) {
        try {
          events.push(...await hub.queryFilter(filter, start, end));
          break;
        } catch (err) {
          const rateLimited = err.message?.includes('rate limit')
            || err.code === 'UNKNOWN_ERROR' || err.code === 'BAD_DATA';
          if (!rateLimited || --retries === 0) throw err;
          await new Promise(r => setTimeout(r, 2000));
        }
      }
      await new Promise(r => setTimeout(r, LOG_DELAY_MS));
    }
    return events;
  }

  // ─── Own-vault cancel ────────────────────────────────────────────────────
  // During GRACE a depositCollateral or repayDebt cancels the kick ONLY if the
  // vault is covered at its declared threshold afterwards (Phase-1 coverage
  // gate). Covered vaults take the cheap path; under-covered vaults need a
  // sized cure or the kick runs into the auction.
  //
  // Mirrors VaultFacet._coverageOk: backing = freeCollateral + deployedCollateral;
  // effective = (debt + pendingDebt) - deployedWsxmr; covered iff
  // backing >= effective * threshold / 1e8. Collateral values normalized
  // 18-dec; debt passed in as actual wsXMR units (normalizedDebt × index).
  // When endogenous pricing is active the caller passes risk.mintThreshold as
  // the effective threshold if it exceeds the vault's self-quote.
  const WSXMR_UNIT = 100000000n;
  const WEI = 1000000000000000000n;
  function coverageState(v, debtActual, thresholdOverride = null) {
    const free = v.collateralShares > v.lockedCollateral
      ? v.collateralShares - v.lockedCollateral : 0n;
    const backing = free + (v.deployedCollateral || 0n);
    const obligations = debtActual + (v.pendingDebt || 0n) + (v.interLPPayableTotal || 0n);
    const deployedWsxmr = v.deployedWsxmr || 0n;
    const effective = obligations > deployedWsxmr ? obligations - deployedWsxmr : 0n;
    const threshold = thresholdOverride || (v.thresholdSharesPerWsxmr || 0n);
    const required = effective * threshold / WSXMR_UNIT;
    return { backing, required, shortfall: required > backing ? required - backing : 0n, obligations, deployedWsxmr };
  }

  // wsXMR repay needed so post-repay coverage holds. Solves
  // backing >= (obligations - repay - deployedWsxmr) * threshold / 1e8.
  function repayNeededForCoverage(v, cov, thresholdOverride = null) {
    const threshold = thresholdOverride || (v.thresholdSharesPerWsxmr || 0n);
    if (threshold === 0n) return null;
    // Max effective obligations the backing can support.
    const effMax = (cov.backing * WSXMR_UNIT) / threshold;
    const obligationsMax = effMax + cov.deployedWsxmr;
    const needed = cov.obligations > obligationsMax ? cov.obligations - obligationsMax : 0n;
    return needed;
  }

  async function cancelOwnKick(vaultAddr, state) {
    const entry = watched.get(vaultAddr);
    if (entry && entry.cancelAttempted) return;
    watched.set(vaultAddr, { ...(entry || {}), cancelAttempted: true });

    try {
      const vault = await hub.getVault(vaultAddr);
      const index = typeof hub.globalDebtIndex === 'function'
        ? await hub.globalDebtIndex().catch(() => WEI)
        : WEI;
      const debtActual = ((vault.normalizedDebt || 0n) * index) / WEI;
      let effectiveThreshold = vault.thresholdSharesPerWsxmr || 0n;
      try {
        if (typeof hub.getEndogenousRisk === 'function') {
          const risk = await hub.getEndogenousRisk();
          if (risk && risk.active && BigInt(risk.mintThreshold || 0) > effectiveThreshold) {
            effectiveThreshold = BigInt(risk.mintThreshold);
          }
        }
      } catch { /* older deployment — threshold fallback */ }
      const cov = coverageState(vault, debtActual, effectiveThreshold);

      if (cov.shortfall === 0n) {
        await cheapCancel(vaultAddr);
      } else {
        // Under-covered: sized cure required. Prefer a collateral top-up that
        // covers the shortfall (+0.5% buffer); fall back to a wsXMR repay that
        // restores coverage; warn if neither is affordable.
        const coll = await collateralToken();
        const collBalance = await coll.balanceOf(wallet.address);
        const token = await wsxmrToken();
        const wsxmrBalance = await token.balanceOf(wallet.address);

        // Normalized→raw scale: prefer the hub's collateralScale; fall back to
        // the token's decimals() if an older ABI lacks the getter.
        let scale = typeof hub.collateralScale === 'function'
          ? await hub.collateralScale().catch(() => 0n)
          : 0n;
        if (scale === 0n) {
          try {
            const dec = Number(await coll.decimals());
            scale = dec >= 18 ? 1n : 10n ** BigInt(18 - dec);
          } catch { scale = 1n; }
        }
        const depositNorm = (cov.shortfall * 1005n) / 1000n;
        const depositRaw = depositNorm / scale + 1n;

        if (collBalance >= depositRaw) {
          const allowance = await coll.allowance(wallet.address, ctx.hubAddress);
          if (allowance < depositRaw) {
            const an = await getNextNonce();
            const atx = await coll.approve(ctx.hubAddress, ethers.MaxUint256, { nonce: an });
            console.log(`${LTAG} Collateral approve tx: ${atx.hash}`);
            await atx.wait();
          }
          const nonce = await getNextNonce();
          console.log(`${LTAG} Under-covered kick cancel: depositCollateral(${depositRaw} raw) to restore threshold coverage`);
          const tx = await hub.depositCollateral(depositRaw, { nonce });
          console.log(`${LTAG} depositCollateral tx: ${tx.hash}`);
          await tx.wait();
        } else {
          const needed = repayNeededForCoverage(vault, cov, effectiveThreshold);
          const repay = needed === null ? null : (needed > debtActual ? debtActual : needed);
          if (repay !== null && repay > 0n && wsxmrBalance >= repay) {
            const nonce = await getNextNonce();
            console.log(`${LTAG} Under-covered kick cancel: repayDebt(${repay}) to restore threshold coverage`);
            const tx = await hub.repayDebt(repay, { nonce });
            console.log(`${LTAG} repayDebt tx: ${tx.hash}`);
            await tx.wait();
          } else {
            console.warn(`${LTAG} AUTOCANCEL: vault under-covered (shortfall ${cov.shortfall} norm) and cannot afford cure — collateral ${collBalance} < ${depositRaw} raw, wsXMR ${wsxmrBalance} < repay ${repay ?? 'n/a'}. Kick will run to auction; top up collateral or repay debt!`);
            return;
          }
        }
      }

      // Verify the kick actually cancelled — coverage-gated cancels can
      // silently no-op if our sizing was off.
      const after = await hub.auctionState(vaultAddr);
      if (after.active) {
        console.warn(`${LTAG} Cancel attempt did not clear the kick on ${vaultAddr} — vault still under-covered at its effective market/static threshold. Manual intervention needed.`);
      } else {
        console.log(`${LTAG} Kick cancelled — kicker bond credited to vault equity`);
      }
    } catch (err) {
      resetNonceCache();
      console.error(`${LTAG} Autocancel failed for ${vaultAddr}: ${err.shortMessage || err.message}`);
    }
  }

  // Cheapest cancel for an already-covered vault: burn 1 unit of wsXMR debt;
  // fall back to a tiny collateral deposit when we hold none.
  async function cheapCancel(vaultAddr) {
    const token = await wsxmrToken();
    const balance = await token.balanceOf(wallet.address);
    if (balance > 0n) {
      const nonce = await getNextNonce();
      console.log(`${LTAG} Cancelling kick on our vault via repayDebt(1) — burns 1 unit, takes kicker bond`);
      const tx = await hub.repayDebt(1n, { nonce });
      console.log(`${LTAG} repayDebt tx: ${tx.hash}`);
      await tx.wait();
      return;
    }

    const coll = await collateralToken();
    const collBalance = await coll.balanceOf(wallet.address);
    if (collBalance < DEPOSIT_RAW) {
      console.warn(`${LTAG} AUTOCANCEL: no wsXMR and collateral balance ${collBalance} < ${DEPOSIT_RAW} — cannot cancel, add funds!`);
      return;
    }
    const allowance = await coll.allowance(wallet.address, ctx.hubAddress);
    if (allowance < DEPOSIT_RAW) {
      const an = await getNextNonce();
      const atx = await coll.approve(ctx.hubAddress, ethers.MaxUint256, { nonce: an });
      console.log(`${LTAG} Collateral approve tx: ${atx.hash}`);
      await atx.wait();
    }
    const nonce = await getNextNonce();
    console.log(`${LTAG} Cancelling kick on our vault via depositCollateral(${DEPOSIT_RAW} raw)`);
    const tx = await hub.depositCollateral(DEPOSIT_RAW, { nonce });
    console.log(`${LTAG} depositCollateral tx: ${tx.hash}`);
    await tx.wait();
  }

  // ─── Seeded bid ──────────────────────────────────────────────────────────
  // Guarantees auction liveness day one. Only bids while X(t) >= floor — we
  // never accept a deeper haircut than configured. Needs wsXMR >= full debt.
  async function maybeSeedBid(vaultAddr, state) {
    const entry = watched.get(vaultAddr);
    if (entry && entry.bidAttempted) return;
    if (vaultAddr.toLowerCase() === wallet.address.toLowerCase()) return; // own vault -> cancel path

    try {
      const vault = await hub.getVault(vaultAddr);
      const debt = vault.normalizedDebt; // index is fixed 1e18 -> normalized == actual
      if (debt === 0n) return;
      const token = await wsxmrToken();
      const balance = await token.balanceOf(wallet.address);
      if (balance < debt) {
        console.log(`${LTAG} Seeded bid skipped on ${vaultAddr}: wsXMR balance ${balance} < debt ${debt}`);
        return;
      }
      watched.set(vaultAddr, { ...(entry || {}), bidAttempted: true });
      const nonce = await getNextNonce();
      console.log(`${LTAG} Seeded bid on ${vaultAddr}: X=${state.xBps}bps, debt=${debt} wsXMR`);
      const tx = await hub.bid(vaultAddr, { nonce, gasLimit: 2500000n });
      console.log(`${LTAG} bid tx: ${tx.hash}`);
      await tx.wait();
      console.log(`${LTAG} Bid confirmed on ${vaultAddr}`);
    } catch (err) {
      resetNonceCache();
      console.warn(`${LTAG} Seeded bid failed on ${vaultAddr}: ${err.shortMessage || err.message}`);
    }
  }

  // ─── Poll loop ───────────────────────────────────────────────────────────
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const head = await provider.getBlockNumber();
      if (lastCheckedBlock === 0) {
        lastCheckedBlock = Math.max(ctx.deployment.deployedAtBlock || 0, head - 9999);
      }
      if (head > lastCheckedBlock) {
        for (const filterName of ['KickStarted', 'ReauctionStarted']) {
          const events = await queryFilterChunked(hub.filters[filterName](), lastCheckedBlock + 1, head);
          for (const e of events) {
            const vault = e.args.vault.toLowerCase();
            watched.set(vault, { kicker: e.args.kicker, auctionEnd: e.args.auctionEnd });
            const ours = vault === wallet.address.toLowerCase();
            console.log(`${LTAG} ${filterName}: vault=${e.args.vault} kicker=${e.args.kicker} bond=${e.args.bond} auctionEnd=${e.args.auctionEnd}${ours ? '  <<< OUR VAULT' : ''}`);
          }
        }
        for (const e of await queryFilterChunked(hub.filters.VaultFrozen(), lastCheckedBlock + 1, head)) {
          console.log(`${LTAG} VaultFrozen: ${e.args.vault}${e.args.vault.toLowerCase() === wallet.address.toLowerCase() ? '  <<< OUR VAULT — needs reauction/backstop/full repay' : ''}`);
        }
        for (const e of await queryFilterChunked(hub.filters.AuctionSettled(), lastCheckedBlock + 1, head)) {
          console.log(`${LTAG} AuctionSettled: vault=${e.args.vault} bidder=${e.args.bidder} debt=${e.args.debtCleared} X=${e.args.clearingXBps}bps${e.args.wrongfulKick ? ' (wrongful kick)' : ''}`);
          watched.delete(e.args.vault.toLowerCase());
        }
        lastCheckedBlock = head;
      }

      // Refresh tracked kicks.
      for (const vaultAddr of [...watched.keys()]) {
        let state;
        try {
          state = await hub.auctionState(vaultAddr);
        } catch (err) {
          console.warn(`${LTAG} auctionState(${vaultAddr}) failed: ${err.shortMessage || err.message}`);
          continue;
        }
        if (!state.active) { watched.delete(vaultAddr); continue; }
        const phase = Number(state.phase);
        const ours = vaultAddr === wallet.address.toLowerCase();
        if (ours) {
          if (phase === 0 && AUTOCANCEL) {
            await cancelOwnKick(vaultAddr, state);
          } else if (phase === 0) {
            console.warn(`${LTAG} OUR VAULT KICKED — grace phase, auctionEnd=${state.auctionEnd}. Cancel by depositing collateral or repaying debt.`);
          } else {
            console.warn(`${LTAG} OUR VAULT KICKED — phase ${PHASE_NAMES[phase]}. Grace over; only a FULL debt repay (${await hub.getVault(vaultAddr).then(v => v.normalizedDebt).catch(() => '?')} wsXMR) cancels now.`);
          }
        } else if (SEEDED && phase === 2 && state.xBps >= MIN_X_BPS) {
          await maybeSeedBid(vaultAddr, state);
        }
      }
    } catch (err) {
      console.warn(`${LTAG} poll error: ${err.shortMessage || err.message}`);
    } finally {
      busy = false;
    }
  }

  function start() {
    if (!ENABLED) {
      console.log(`${LTAG} watcher disabled (KICK_WATCH=0)`);
      return;
    }
    console.log(`${LTAG} watcher started — poll ${POLL_MS / 1000}s | autocancel=${AUTOCANCEL} | seededBidder=${SEEDED}${SEEDED ? ` (floor ${MIN_X_BPS}bps)` : ''}`);
    tick().catch(() => {});
    setInterval(() => tick().catch(() => {}), POLL_MS);
  }

  return { start, watched };
}
