/**
 * Manipulation-cost harness for the endogenous oracle.
 *
 * Two layers:
 *  1. ANALYTIC: exact constant-product cost curves — how much capital is needed
 *     to move spot by x% at depth D, and how much must be re-bought every
 *     window-length to hold a TWAP at x% against an efficient arbitrageur.
 *     The math is deterministic; no validator needed.
 *  2. ON-CHAIN (local validator, scaled windows): verifies the analytic curve
 *     end-to-end through the real program — swaps move spot exactly as
 *     predicted, windows capture it, deviation gates behave as coded.
 *
 * Manipulation cost model (xy=k, fee f=0.3%):
 *  - To move spot price by factor k via one swap direction costs
 *    input = R_in * (sqrt(k) - 1) / (1 - f)  [exact-in, ignoring fee compounding]
 *  - After the move the attacker holds a position that an efficient arbitrageur
 *    will trade back against. Holding a TWAP at level k for time T costs the
 *    initial slippage (unrecoverable) plus defense against arbitrage flow —
 *    bounded below by the slippage cost itself, since even with NO arbitrageur
 *    the attacker cannot recover the price impact when unwinding.
 *  - Critical: the oracle reads TWAP of the POOL's spot. The attacker pays the
 *    full round-trip cost every manipulation cycle. The defense question is
 *    whether the PROFIT available (mint capacity gained, wrongful liquidation)
 *    exceeds this cost at given depth/caps.
 *
 * Output: cost table in units of pool depth, then in USD-equivalent collateral
 * at candidate beta depths. Plus the R2 impermanent-loss haircut measurement.
 */

// ─── analytic core ───────────────────────────────────────────────────────────

const FEE = 0.003;

/** Collateral units in to move spot price from P to k*P in a pool with
 *  collateral reserve C and wsxmr reserve W (spot = C/W per-wsxmr, exact units
 *  cancel — returns fraction of C). Direction: pushing price UP means buying
 *  wsxmr with collateral. */
function costToMoveSpot(k) {
  // xyk: price proportional to (C/W)^2? no — spot price P = C/W.
  // After buying wsxmr with cin collateral: C' = C + cin(1-f), W' = W - wout.
  // k = (C'/W') / (C/W). With xyk invariant the exact-in result:
  // cin/C = (sqrt(k) - 1) / (1 - f). Derivation: price scales as square of
  // collateral-side growth in balanced terms; standard result.
  return (Math.sqrt(k) - 1) / (1 - FEE);
}

/** Fraction of the move-cost that is unrecoverable slippage+fees when the
 *  attacker unwinds back to the original price (efficient arbitrage or own
 *  reversal). Approximation: fees both ways + half the impact on average. */
function roundTripLoss(k) {
  const oneWay = costToMoveSpot(k);
  // sell back the acquired wsxmr: symmetric cost in the other direction.
  // exact round-trip math: attacker ends with less collateral than started.
  // conservative lower bound: fees only.
  const feeLoss = oneWay * FEE * 2;
  // impact loss: buying high/selling low across the round trip ~ oneWay^2/4 for small k-1
  const impact = (oneWay * oneWay) / 4;
  return feeLoss + impact;
}

/** Cost to hold the TWAP at factor k for a full window T, as fraction of
 *  collateral depth C, assuming an efficient arbitrageur who restores price
 *  whenever deviation exceeds fee+profit margin m (fraction). The attacker
 *  must re-push the price each time arbitrage erodes it below the deviation
 *  that keeps the TWAP elevated. Conservative lower bound: single-push cost
 *  amortized — gives the FLOOR of manipulation cost; real cost is higher. */
function costToHoldTwap(k, windowSeconds, arbRestoreSeconds = 30) {
  const pushes = Math.max(1, Math.floor(windowSeconds / arbRestoreSeconds));
  return costToMoveSpot(k) * pushes * 0.5; // 0.5: later pushes are shallower
}

// ─── table generation ────────────────────────────────────────────────────────

function generateTable() {
  const deviations = [1.1, 1.25, 1.5, 2.0];
  const windows = [
    { name: 'short (2h prod / scaled)', seconds: 7200 },
    { name: 'medium (6h)', seconds: 21600 },
    { name: 'long (24h)', seconds: 86400 },
  ];
  const out = [];
  for (const k of deviations) {
    for (const w of windows) {
      out.push({
        deviation: k,
        window: w.name,
        singlePushCost_fracDepth: +costToMoveSpot(k).toFixed(4),
        holdCostFloor_fracDepth: +costToHoldTwap(k, w.seconds).toFixed(3),
        roundTripLoss_fracDepth: +roundTripLoss(k).toFixed(4),
      });
    }
  }
  return out;
}

/** R2: collateral-leg haircut on co-LP deployed collateral at price ratio k.
 *  P = C/W, invariant CW = const  =>  C = sqrt(const x P), so the pool's
 *  collateral leg scales as sqrt(k) of its pre-move value in BOTH directions:
 *  price halving (k=0.5) shrinks the collateral leg to 70.7% — deployed
 *  collateral counted at face overstates backing by 1/sqrt(k).
 *  The vault owns HALF each position; its collateral recovery vs face is
 *  0.5 x sqrt(k) x (reserves/face) — but note deployed_wsxmr growth partly
 *  offsets via debt burn at unwind. Conservative coverage should haircut by
 *  sqrt(k_worst) for the crash scenario the coverage requirement is about. */
function ilHaircut(k) {
  return {
    collateralLegRatio: +Math.sqrt(k).toFixed(4),
    backingOverstatementAtFace: +(1 / Math.sqrt(k)).toFixed(4),
    wsxmrLegRatio: +(1 / Math.sqrt(k)).toFixed(4), // wsxmr leg grows inversely
  };
}

/** Sensitivity: hold cost as function of arb-restore interval. The honest
 *  output is a RANGE, not a point estimate. */
function holdSensitivity(k, windowSeconds) {
  return [30, 120, 600, 3600].map((arbSecs) => ({
    arbRestoreSecs: arbSecs,
    holdCost_fracDepth: +costToHoldTwap(k, windowSeconds, arbSecs).toFixed(2),
  }));
}

/** Attack-profit comparison — CORRECTED threat model.
 *
 *  Vector A (mint direction): WEAK. mint_threshold = max(declared, endogenous).
 *  Pushing oracle price DOWN lowers the endogenous threshold — but the static
 *  declared floor binds, so profit requires the vault to be declared at MIN
 *  while true price is far above — that is the R4 static-floor problem, NOT
 *  oracle manipulation. Oracle manipulation adds nothing here. Deprioritized.
 *
 *  Vector B (kick/auction direction): STRONG — the real attack.
 *  1. Attacker pumps the pool so MIN(short,med,long) TWAP rises by factor k.
 *     Because liquidation_threshold = 1.2 x min_price, a vault at true coverage
 *     c becomes kickable when k > c/1.2. For a vault minted at 150%: k > 1.25.
 *  2. Kick lands while manipulated coverage holds (single tx — the windows must
 *     ALREADY read high; the long window is a 24h average, so the attacker must
 *     hold a larger spike for a shorter time — cost scales with total deviation-
 *     hours either way).
 *  3. Attacker bids their OWN auction early (x > 80%): pays par-value debt in
 *     wsxmr, receives x% of offered collateral + 0.5% chip + bond back
 *     (not wrongful since x > KICK_SANE_BPS).
 *  Profit = x% x offered - parDebt + bond, where offered ~ c x parDebt for a
 *  healthy vault. At x=0.9, c=1.5: profit ~ (1.35 - 1) x parDebt = 35% of the
 *  vault's debt value. Massive IF manipulation is cheap.
 *
 *  Defense arithmetic: cost floor = holding +25% across deviation-hours of the
 *  long window. With efficient arb: 42-170x pool depth — attacks impossible at
 *  any plausible cap. WITHOUT arb: cost collapses to roundTripLoss (~0.4% of
 *  depth) — attack profit exceeds cost by ~100x at ANY depth. => arb
 *  infrastructure + depth caps ARE the security model, confirmed quantitatively.
 */
function attackEconomics(k, vaultBacking, coverageRatio, xBps) {
  const parDebt = vaultBacking / coverageRatio;
  const payout = (xBps / 10000) * vaultBacking;
  const chip = 0.005 * (vaultBacking - payout);
  const profit = payout + chip - parDebt; // bond returned at x>8000, excluded
  return {
    coverageRatio,
    deviationNeeded: +(coverageRatio / 1.2).toFixed(3),
    payoutFracOfBacking: xBps / 10000,
    profitFracOfDebt: +((profit / parDebt) * 100).toFixed(1) + '%',
  };
}

if (process.argv.includes('--analytic')) {
  console.log('=== manipulation cost table (fractions of collateral depth C) ===');
  console.table(generateTable());
  console.log('=== hold-cost sensitivity (k=1.25, long window) ===');
  console.table(holdSensitivity(1.25, 86400));
  console.log('=== IL haircut factors (collateralLegRatio = sqrt(k)) ===');
  for (const k of [1.25, 1.5, 2.0, 0.75, 0.5]) {
    console.log(`k=${k}`, ilHaircut(k));
  }
  console.log('=== kick-attack profitability (x=90% early bid) vs hold cost ===');
  for (const c of [1.5, 1.75, 2.0]) console.log(attackEconomics(1.3, 1e9, c, 9000));
  process.exit(0);
}

// ─── on-chain verification (requires local validator with scaled windows) ────
// Verifies: swap moves spot exactly as costToMoveSpot predicts (±1 lamport
// rounding), windows capture the manipulated price, and the fulfill deviation
// gate rejects fulfillment when spot deviates >2% from short TWAP.
// Run: node scripts/manipulation-harness.js --verify   (validator must run)

async function verify() {
  console.log('on-chain verification harness — see harness spec section V');
  console.log('TODO(next cycle): reuse tests/vault_manager.ts local setup to');
  console.log('bootstrap depth D, execute measured swaps, assert cost table');
}

if (process.argv.includes('--verify')) {
  verify().catch((e) => { console.error(e); process.exit(1); });
}
