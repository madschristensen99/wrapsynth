import * as ethers from 'ethers';

/**
 * Liquidation keeper for the endogenous-CDP deployment.
 *
 * When the on-chain endogenous risk engine is active, this keeper trusts the
 * chain's own multi-window market-priced liquidation view (`isVaultLiquidatableV2` on asset-leg deployments) and does
 * not use third-party price sources. If the engine is inactive, it falls back
 * to shadow/probe scanning using DISPLAY-ONLY public market prices. The Dutch
 * auction remains the actual collateral execution mechanism either way.
 *
 * Safety posture:
 *  - Shadow mode by default: CR_KICK_ENABLED must be "true" to send kick txs.
 *    With it off, the keeper still scans and logs what it WOULD kick.
 *  - Wrongful kicks cost the keeper its bond (KICK_SANE_BPS path pays the LP),
 *    so the floor defaults to 100% — only kick when the vault is genuinely
 *    underwater at display prices, never merely "thin".
 *  - Skips: inactive/frozen vaults, active kicks, cooldown, zero debt, own
 *    vault, insufficient bond balance, missing prices.
 *
 * Env:
 *   CR_KEEPER=0               disable entirely (default: enabled, shadow mode)
 *   CR_KEEPER_POLL_MS=60000   scan interval
 *   CR_FLOOR_PCT=100          kick when market CR < this % (display prices)
 *   CR_KICK_ENABLED=false     "true" = send real kick() txs (spends bond)
 *   CR_MAX_KICKS_PER_POLL=3   rate limit per scan
 *
 * ctx = { key, provider, wallet, hub, hubAddress, nonce, deployment,
 *         usesL1BlockNumber, logChunkSize }
 */
export function createCrKeeper(ctx) {
  const CHAIN = ctx.key;
  const LTAG = `[${CHAIN}][CRKeeper]`;
  const provider = ctx.provider;
  const wallet = ctx.wallet;
  const hub = ctx.hub;
  const getNextNonce = () => ctx.nonce.getNextNonce();
  const resetNonceCache = () => ctx.nonce.resetNonceCache();

  // ─── Config ─────────────────────────────────────────────────────────────
  const ENABLED = (process.env.CR_KEEPER || '1') !== '0';
  const POLL_MS = parseInt(process.env.CR_KEEPER_POLL_MS || '60000', 10);
  const FLOOR_PCT = parseFloat(process.env.CR_FLOOR_PCT || '100');
  const KICK_ENABLED = (process.env.CR_KICK_ENABLED || 'false').toLowerCase() === 'true';
  const MAX_KICKS_PER_POLL = parseInt(process.env.CR_MAX_KICKS_PER_POLL || '3', 10);
  const ORACLE_POKE_ENABLED = (process.env.ORACLE_POKE || '1') !== '0';
  const ORACLE_POKE_TX_MS = parseInt(process.env.ORACLE_POKE_TX_MS || '300000', 10);

  // wsXMR base units = 1e8 per XMR; normalized collateral is always 18-dec.

  // Display-price proxies per collateral symbol — mirrors
  // frontend/js/prices.js DEFAULT_PROXIES, with CoinGecko ids taken from the
  // per-chain pegBots (proven for these exact tokens).
  const COLLATERAL_PROXIES = {
    QQQB: { yahoo: 'QQQ', coingecko: 'invesco-qqq-trust' },
    cbBTC: { yahoo: 'BTC-USD', coingecko: 'bitcoin' },
    SPY: { yahoo: 'SPY', coingecko: 'spdr-s-p-500-etf-trust' },
    sDAI: { yahoo: null, coingecko: 'dai' },
    DAI: { yahoo: null, coingecko: 'dai' },
    USDC: { fixedUsd: 1 },
  };
  const XMR_YAHOO = 'XMR-USD';
  const XMR_CG = 'monero';

  // ─── Prices (display-only, 45s cache) ───────────────────────────────────
  let collSymbol = null;      // resolved once from the collateral token
  let collSymbolTried = false;
  let priceCache = null;      // { xmr, coll, src }
  let priceCacheAt = 0;
  const PRICE_CACHE_MS = 45000;

  const ERC20_ABI = [
    'function balanceOf(address) view returns (uint256)',
    'function allowance(address owner, address spender) view returns (uint256)',
    'function approve(address spender, uint256 amount) returns (bool)',
    'function symbol() view returns (string)',
    'function decimals() view returns (uint8)',
  ];
  let collateral = null;
  async function collateralToken() {
    if (!collateral) {
      const addr = (ctx.deployment.contracts && ctx.deployment.contracts.collateral)
        || ctx.deployment.collateral || await hub.collateralToken();
      collateral = new ethers.Contract(addr, ERC20_ABI, wallet);
    }
    return collateral;
  }

  async function yahooPrice(symbol) {
    const res = await fetch(
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=1d`,
      { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'Mozilla/5.0' } }
    );
    const j = await res.json();
    const p = j?.chart?.result?.[0]?.meta?.regularMarketPrice;
    if (!p) throw new Error(`no Yahoo price for ${symbol}`);
    return p;
  }

  async function coingeckoPrices(ids) {
    const res = await fetch(
      `https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd`,
      { signal: AbortSignal.timeout(8000) }
    );
    return res.json();
  }

  async function resolveCollSymbol(coll) {
    if (collSymbolTried) return collSymbol;
    collSymbolTried = true;
    try {
      const s = await coll.symbol();
      collSymbol = COLLATERAL_PROXIES[s] ? s : null;
      if (!collSymbol) console.warn(`${LTAG} No price proxy for collateral symbol "${s}" — keeper disabled`);
    } catch (e) {
      console.warn(`${LTAG} collateral symbol() failed: ${e.shortMessage || e.message}`);
    }
    return collSymbol;
  }

  async function fetchPrices() {
    if (priceCache && Date.now() - priceCacheAt < PRICE_CACHE_MS) return priceCache;
    const coll = await collateralToken();
    const sym = await resolveCollSymbol(coll);
    if (!sym) return null;
    const px = COLLATERAL_PROXIES[sym];

    if (px.fixedUsd) {
      // USD-stable collateral needs no collateral-leg price source. XMR still
      // comes from the display-only Yahoo/CoinGecko path.
      const attempts = [
        ['yahoo', async () => ({ xmr: await yahooPrice(XMR_YAHOO), coll: px.fixedUsd })],
        ['coingecko', async () => {
          const j = await coingeckoPrices(XMR_CG);
          const x = j[XMR_CG]?.usd;
          if (!x) throw new Error('incomplete CoinGecko response');
          return { xmr: x, coll: px.fixedUsd };
        }],
      ];
      for (const [src, fn] of attempts) {
        try {
          const p = await fn();
          if (p.xmr > 0 && p.coll > 0) {
            priceCache = { ...p, src };
            priceCacheAt = Date.now();
            return priceCache;
          }
        } catch (e) { /* try next source */ }
      }
      console.warn(`${LTAG} price fetch failed — skipping scan`);
      return null;
    }

    // Yahoo first (both legs), CoinGecko fallback — same posture as pegBot.
    const attempts = [];
    if (px.yahoo) {
      attempts.push(['yahoo', async () => ({
        xmr: await yahooPrice(XMR_YAHOO),
        coll: await yahooPrice(px.yahoo),
      })]);
    }
    if (px.coingecko && XMR_CG) {
      attempts.push(['coingecko', async () => {
        const j = await coingeckoPrices(`${XMR_CG},${px.coingecko}`);
        const x = j[XMR_CG]?.usd, c = j[px.coingecko]?.usd;
        if (!x || !c) throw new Error('incomplete CoinGecko response');
        return { xmr: x, coll: c };
      }]);
    }
    for (const [src, fn] of attempts) {
      try {
        const p = await fn();
        if (p.xmr > 0 && p.coll > 0) {
          priceCache = { ...p, src };
          priceCacheAt = Date.now();
          return priceCache;
        }
      } catch (e) { /* try next source */ }
    }
    console.warn(`${LTAG} price fetch failed — skipping scan`);
    return null;
  }

  // ─── Chain helpers ──────────────────────────────────────────────────────
  // Contract cooldowns use block.timestamp (Unix seconds), not chain block numbers.
  async function contractBlockNumber() {
    const b = await provider.getBlock('latest');
    if (!b || b.timestamp === undefined || b.timestamp === null) {
      throw new Error('latest block timestamp unavailable');
    }
    return Number(b.timestamp);
  }

  // ─── Vault evaluation ───────────────────────────────────────────────────
  // Market CR mirrors _coverageOk backing (free + deployed collateral) but
  // values it at DISPLAY prices — never sent on-chain. debt in wsXMR base
  // units (1e8); normalized collateral is always 18-dec.

  const warned = new Map(); // vault -> last warn ts (log throttle)
  function warnOnce(addr, key, msg) {
    const k = `${addr}:${key}`;
    const now = Date.now();
    if (!warned.has(k) || now - warned.get(k) > 300000) {
      warned.set(k, now);
      console.warn(`${LTAG} ${msg}`);
    }
  }

  async function endogenousRisk() {
    try {
      if (typeof hub.getEndogenousRisk !== 'function') return null;
      return await hub.getEndogenousRisk();
    } catch {
      return null;
    }
  }

  // ─── Oracle-security checkpoint keeper ─────────────────────────────────
  // Mutating mint/co-LP/debt paths update checkpoints, but price-only security
  // interruptions need a permissionless poke. To avoid burning gas before any
  // oracle security exists, only send while measured security is nonzero or a
  // stored checkpoint still needs resetting. Once seeded, keep poking regularly
  // so continuity/recovery clocks reflect interruptions rather than silence.
  let lastOraclePokeAt = 0;
  let oraclePokeInFlight = false;

  async function maybePokeOracleSecurity(risk) {
    if (!ORACLE_POKE_ENABLED || oraclePokeInFlight || !risk || typeof hub.pokeOracleSecurity !== 'function') return;
    const now = Date.now();
    if (now - lastOraclePokeAt < ORACLE_POKE_TX_MS) return;

    let security = 0n;
    try { security = BigInt(risk.oracleSecuritySystem || 0); } catch { security = 0n; }
    const securitySince = hub.oracleSecuritySince
      ? await hub.oracleSecuritySince().catch(() => 0n)
      : 0n;
    const checkpointOpen = BigInt(securitySince || 0) !== 0n;
    if (security === 0n && !checkpointOpen) return;

    oraclePokeInFlight = true;
    lastOraclePokeAt = now;
    try {
      const nonce = await getNextNonce();
      const tx = await hub.pokeOracleSecurity({ nonce });
      console.log(`${LTAG} oracle-security poke tx: ${tx.hash}`);
      await tx.wait();
      console.log(`${LTAG} oracle-security poke confirmed`);
    } catch (e) {
      resetNonceCache();
      console.warn(`${LTAG} oracle-security poke failed: ${e.shortMessage || e.message}`);
    } finally {
      oraclePokeInFlight = false;
    }
  }

  async function scan() {
    const risk = await endogenousRisk();
    await maybePokeOracleSecurity(risk);
    const endogenousActive = Boolean(risk && risk.active);
    let prices = null;
    if (!endogenousActive) {
      prices = await fetchPrices();
      if (!prices) return;
    }

    let count;
    try {
      count = Number(await hub.getVaultCount());
    } catch (e) {
      console.error(`${LTAG} getVaultCount failed: ${e.shortMessage || e.message}`);
      return;
    }
    if (count === 0) return;

    const [index, currentBlock, cooldownBlocks, kickBondMin] = await Promise.all([
      hub.globalDebtIndex().catch(() => 1000000000000000000n),
      contractBlockNumber().catch(() => null),
      hub.KICK_COOLDOWN_BLOCKS ? hub.KICK_COOLDOWN_BLOCKS().catch(() => 21600n) : Promise.resolve(21600n),
      hub.kickBondMin ? hub.kickBondMin().catch(() => 0n) : Promise.resolve(0n),
    ]);
    if (currentBlock === null) {
      console.error(`${LTAG} cannot read contract block number — skipping scan`);
      return;
    }

    // Fetch vault state in chunks to bound RPC fan-out.
    const candidates = [];
    const CHUNK = 10;
    for (let start = 0; start < count; start += CHUNK) {
      const addrs = [];
      for (let i = start; i < Math.min(start + CHUNK, count); i++) {
        try { addrs.push(await hub.getVaultAtIndex(i)); } catch { /* skip */ }
      }
      const states = await Promise.all(addrs.map(async (addr) => {
        const [v, st, lastResolved, frozen, endogenousLiquidatable] = await Promise.all([
          hub.getVault(addr).catch(() => null),
          hub.auctionState(addr).catch(() => null),
          hub.vaultLastKickResolved ? hub.vaultLastKickResolved(addr).catch(() => 0n) : Promise.resolve(0n),
          hub.vaultFrozen ? hub.vaultFrozen(addr).catch(() => false) : Promise.resolve(false),
          endogenousActive && typeof hub.isVaultLiquidatableV2 === 'function'
            ? hub.isVaultLiquidatableV2(addr).catch(() => (
                typeof hub.isVaultLiquidatable === 'function'
                  ? hub.isVaultLiquidatable(addr).catch(() => false)
                  : false
              ))
            : (endogenousActive && typeof hub.isVaultLiquidatable === 'function'
                ? hub.isVaultLiquidatable(addr).catch(() => false)
                : Promise.resolve(false)),
        ]);
        return { addr, v, st, lastResolved, frozen, endogenousLiquidatable };
      }));

      for (const { addr, v, st, lastResolved, frozen, endogenousLiquidatable } of states) {
        try {
          if (!v || !v.active || !st) continue;
          if (frozen || st.active) continue;                              // kick/auction running or frozen
          if (addr.toLowerCase() === wallet.address.toLowerCase()) continue; // own vault — fix it, don't kick it

          const debtActual = (BigInt(v.normalizedDebt || 0) * BigInt(index)) / 1000000000000000000n;
          const obligations = debtActual + BigInt(v.pendingDebt || 0) + BigInt(v.interLPPayableTotal || 0);
          if (obligations === 0n) continue;                             // kick() requires debt

          const free = BigInt(v.collateralShares || 0) > BigInt(v.lockedCollateral || 0)
            ? BigInt(v.collateralShares) - BigInt(v.lockedCollateral) : 0n;
          const backing = free + BigInt(v.deployedCollateral || 0);

          let cr = Infinity;
          let reason = '';
          if (endogenousActive) {
            if (!endogenousLiquidatable) continue;
            cr = 0;
            reason = 'endogenous liquidation trigger';
          } else {
            const collHuman = Number(backing) / 1e18;
            const debtHuman = Number(obligations) / 1e8;
            const collUsd = collHuman * prices.coll;
            const debtUsd = debtHuman * prices.xmr;
            cr = debtUsd > 0 ? (collUsd / debtUsd) * 100 : (collUsd > 0 ? Infinity : 0);
            if (!(cr < FLOOR_PCT)) continue;
            reason = `display marketCR=${cr.toFixed(1)}% < ${FLOOR_PCT}% floor`;
          }
          if (currentBlock < BigInt(lastResolved) + BigInt(cooldownBlocks)) {
            warnOnce(addr, 'cooldown', `${addr} under floor (${cr.toFixed(1)}% < ${FLOOR_PCT}%) but on kick cooldown`);
            continue;
          }

          // Bond affordability pre-check — kick() pulls collateral from us.
          const collShares = BigInt(v.collateralShares || 0);
          let bondNorm = (collShares * 200n) / 10000n; // KICK_BOND_BPS
          if (bondNorm < BigInt(kickBondMin)) bondNorm = BigInt(kickBondMin);
          const coll = await collateralToken();
          const scale = await hub.collateralScale().catch(() => 0n);
          let scaleEff = scale;
          if (scaleEff === 0n) {
            try {
              const dec = Number(await coll.decimals());
              scaleEff = dec >= 18 ? 1n : 10n ** BigInt(18 - dec);
            } catch { scaleEff = 1n; }
          }
          const bondRaw = bondNorm / scaleEff;
          const bal = await coll.balanceOf(wallet.address).catch(() => 0n);
          if (bondRaw > 0n && bal < bondRaw) {
            warnOnce(addr, 'bond', `${addr} under floor (${cr.toFixed(1)}%) but bond ${bondRaw} > balance ${bal} — fund the keeper wallet`);
            continue;
          }

          candidates.push({ addr, cr, bondRaw, reason });
        } catch (e) {
          console.warn(`${LTAG} eval failed for ${addr}: ${e.shortMessage || e.message}`);
        }
      }
    }

    if (candidates.length === 0) return;
    candidates.sort((a, b) => a.cr - b.cr);
    const toKick = candidates.slice(0, MAX_KICKS_PER_POLL);

    for (const c of toKick) {
      const label = `${c.addr} ${c.reason}`;
      if (!KICK_ENABLED) {
        console.log(`${LTAG} [SHADOW] would kick ${label} (bond ~${c.bondRaw} raw) — set CR_KICK_ENABLED=true to send`);
        continue;
      }
      try {
        const coll = await collateralToken();
        const allowance = await coll.allowance(wallet.address, ctx.hubAddress);
        if (allowance < c.bondRaw) {
          const an = await getNextNonce();
          const atx = await coll.approve(ctx.hubAddress, ethers.MaxUint256, { nonce: an });
          console.log(`${LTAG} collateral approve tx: ${atx.hash}`);
          await atx.wait();
        }
        const nonce = await getNextNonce();
        console.log(`${LTAG} KICKING ${label}`);
        const tx = await hub.kick(c.addr, { nonce });
        console.log(`${LTAG} kick tx: ${tx.hash}`);
        await tx.wait();
        console.log(`${LTAG} kick confirmed for ${c.addr} — grace window open`);
      } catch (e) {
        resetNonceCache();
        console.error(`${LTAG} kick failed for ${c.addr}: ${e.shortMessage || e.message}`);
      }
    }
    if (candidates.length > toKick.length) {
      console.log(`${LTAG} ${candidates.length - toKick.length} more under-floor vault(s) deferred to next poll`);
    }
  }

  let timer = null;
  let scanning = false;
  async function tick() {
    if (scanning) return;
    scanning = true;
    try { await scan(); }
    catch (e) { console.error(`${LTAG} scan error: ${e.shortMessage || e.message}`); }
    finally { scanning = false; }
  }

  function start() {
    if (!ENABLED) {
      console.log(`${LTAG} disabled (CR_KEEPER=0)`);
      return;
    }
    console.log(`${LTAG} started — poll ${POLL_MS / 1000}s | floor ${FLOOR_PCT}% | kick=${KICK_ENABLED ? 'LIVE' : 'shadow'} | oracle-poke=${ORACLE_POKE_ENABLED ? `${ORACLE_POKE_TX_MS / 1000}s` : 'off'}`);
    tick();
    timer = setInterval(tick, POLL_MS);
    if (timer.unref) timer.unref();
  }

  return { start };
}
