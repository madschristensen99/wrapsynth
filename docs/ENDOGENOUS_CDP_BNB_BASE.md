# Endogenous-CDP Deployments: BNB QQQB and Base cbBTC

> Status: implementation write-up for the updated WrapSynth risk model.
> These deployments are **third-party-oracle-free**, not literally oracle-free:
> the protocol's own wsXMR/collateral pool is an endogenous market oracle.
> Atomic mint/burn execution remains independent of price data.

## 1. Shared protocol model

Both chains run the same hub/facet stack and the same risk rules:

| Component | Rule |
|---|---|
| Atomic execution | Ed25519 key-reveal mint/burn completion and refund paths do not depend on market prices |
| Endogenous price source | the deployment's own wsXMR/collateral V3 pool |
| TWAP windows | 2 hours, 6 hours, 24 hours |
| Mint gate | highest of the three window prices, scaled to 150% coverage |
| Liquidation trigger | lowest of the three window prices, scaled to 120% coverage |
| Liquidity activation | total time-weighted harmonic liquidity must meet `ENDOGENOUS_MIN_LIQUIDITY`, capped by current active liquidity; protocol co-LP liquidity is included as trusted endogenous depth |
| Collateral execution | Dutch auction only; the TWAP never sets the seizure price |
| Circular liquidity | protocol co-LP liquidity is counted toward activation. This is a deliberate circularity/trust tradeoff because co-LP is the primary market-making mechanism; it is not independent manipulation resistance |
| Fallback mode | if the endogenous engine is inactive, minting uses the vault/static-threshold model and price-triggered liquidation is disabled |

The asymmetric windows are intentional:

- manipulating the price **down** should not create cheap minting capacity, so minting uses the highest window;
- manipulating the price **up briefly** should not liquidate vaults, so liquidation uses the lowest window;
- collateral is never seized at either TWAP value.

### Current liquidation limitation

Auctions still require a bidder to pay a vault's **full debt**. Partial liquidation / partial bids are not implemented. This makes liquidation less capital-efficient and remains a design limitation, especially during wsXMR liquidity stress.

## 2. Deployment parameter safety

`ENDOGENOUS_MIN_LIQUIDITY` is set before `lockDeployer()` and cannot be repaired afterwards.

The deploy scripts therefore refuse a zero value unless the operator explicitly sets:

```bash
ALLOW_ENDOGENOUS_DISABLED=true
```

That escape hatch is only for a deliberate permanent floor-only deployment. It should not be used for the intended endogenous-CDP launch.

`MIN_THRESHOLD` is also immutable. If not supplied, the BNB/Base deploy scripts derive it at **150% of the initial XMR/collateral ratio**, using a fixed **$420 XMR input** unless `XMR_INITIAL_PRICE_USD` is set. Collateral prices may still be fetched off-chain for pool initialization/static-floor derivation. This is only an anti-dust static fallback floor. It is not a substitute for active endogenous pricing and it can go stale as market prices move. Production operators can instead set it explicitly:

```bash
MIN_THRESHOLD=<normalized-collateral-per-1e8-wsXMR>
```

All collateral thresholds use normalized 18-decimal collateral units per `1e8` raw wsXMR units (one whole wsXMR).

`KICK_BOND_MIN` is immutable too. If not supplied, the deploy scripts derive approximately **$50 of collateral** from the same deploy-time collateral-price input. The 2% vault-collateral bond dominates for meaningful vaults; the absolute minimum only prevents dust-sized vaults from being griefed for free. Set it explicitly if a different anti-spam/liquidator-access trade-off is intended.

## 3. Choosing `ENDOGENOUS_MIN_LIQUIDITY`

The value is in Uniswap/PancakeSwap V3 **virtual liquidity units `L`**, not dollars and not token units.

For rough calibration of a balanced full-range position:

```text
L ≈ sqrt(collateral_raw_amount × wsxmr_raw_amount)
```

The production calculation should be done from the intended real liquidity distribution at deployment time. Concentrated liquidity can create a large virtual `L` with much less actual value and can disappear when price leaves the range, so the floor should include a large safety discount.

The floor is static and does not automatically scale with future wsXMR debt. It must therefore be chosen for the maximum debt the deployment is expected to protect, not merely day-one supply. If expected system debt grows beyond what the floor was meant to protect, the safe operational answer is a new parameter deployment/migration, not quietly treating the old floor as sufficient.

---

# 4. BNB Chain — QQQB collateral

## Chain and asset facts

| Item | Value |
|---|---|
| Chain | BNB Smart Chain, chain id 56 |
| Collateral | QQQB — `0x205812CdBed920aFf76C6580abD681a46D11efc7` |
| Collateral decimals | 18 |
| `collateralScale` | 1 |
| AMM | PancakeSwap V3 |
| Pool fee | 500 (0.05%) |
| Tick spacing | 10 |
| Factory | `0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865` |
| Position manager | `0x46A15B0b27311cedF172AB29E4f4766fbE7F4364` |

Because QQQB has 18 decimals and wsXMR has 8, raw pool prices require a `1e10` decimal correction when initializing or interpreting whole-token ratios.

## Illustrative static-floor calculation

At purely illustrative prices of XMR = \$420 and QQQB = \$600:

```text
spot collateral per wsXMR = 420 / 600 = 0.70 QQQB
150% fallback floor       = 1.05 QQQB
MIN_THRESHOLD             = 1.05e18 = 1050000000000000000
```

Do not copy this number blindly. Recalculate or explicitly choose it at deployment time.

## Illustrative liquidity calibration

At the same illustrative prices, roughly \$100k of balanced full-range two-sided liquidity corresponds to:

```text
wsXMR side: 128.2 wsXMR = 1.282e10 raw
QQQB side:  83.3 QQQB  = 8.33e19 raw
L ≈ sqrt(1.282e10 × 8.33e19) ≈ 1.03e15
```

So a hypothetical \$250k total-trusted-liquidity activation target is around `2.6e15` full-range-equivalent `L` at those prices. This is an order-of-magnitude example only; concentrated liquidity must be discounted.

## BNB-specific risks

- QQQB is an upgradeable tokenized-stock proxy with issuer controls, including freeze/blacklist risk.
- Tokenized-stock liquidity can be thinner and more discontinuous than crypto-native collateral, especially outside equity-market hours.
- QQQB can deviate from the underlying QQQ price; the protocol does not use a third-party QQQ oracle to correct that.
- PancakeSwap observation cardinality must actually be populated by enough pool activity over time. Increasing cardinality capacity is not the same as having mature observations.

## Deploy command

```bash
cd ethereum
PRIVATE_KEY=<deployer-key> \
BSC_RPC_URL=<bnb-rpc> \
ENDOGENOUS_MIN_LIQUIDITY=<conservative-L-floor> \
forge script script/DeployBnb.s.sol:DeployBnb \
  --rpc-url "$BSC_RPC_URL" --broadcast --verify -vvvv
```

Optional explicit parameters:

```bash
MIN_THRESHOLD=<18dec-normalized-floor>
KICK_BOND_MIN=<18dec-normalized-bond-floor>
```

For a dry run:

```bash
ENDOGENOUS_MIN_LIQUIDITY=<conservative-L-floor> \
PRIVATE_KEY=<deployer-key> \
npm run deploy:dry:bnb
```

---

# 5. Base — cbBTC collateral

## Chain and asset facts

| Item | Value |
|---|---|
| Chain | Base, chain id 8453 |
| Collateral | cbBTC — `0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf` |
| Collateral decimals | 8 |
| `collateralScale` | `1e10` |
| AMM | Uniswap V3 on Base |
| Pool fee | 500 (0.05%) |
| Tick spacing | 10 |
| Factory | `0x33128a8fC17869897dcE68Ed026d694621f6FDfD` |
| Position manager | `0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1` |

cbBTC and wsXMR both use 8 raw decimals. Therefore a whole-token ratio of one cbBTC per wsXMR is a raw-token pool ratio of exactly 1. Internally, raw cbBTC is multiplied by `collateralScale = 1e10` to produce normalized 18-decimal collateral units.

## Illustrative static-floor calculation

At purely illustrative prices of XMR = \$390 and BTC/cbBTC = \$100,000:

```text
spot collateral per wsXMR = 390 / 100000 = 0.0039 cbBTC
150% fallback floor       = 0.00585 cbBTC
MIN_THRESHOLD             = 0.00585e18 = 5850000000000000
```

Do not copy this number blindly. Recalculate or explicitly choose it at deployment time.

## Illustrative liquidity calibration

At the same illustrative prices, roughly \$100k of balanced full-range two-sided liquidity corresponds to:

```text
wsXMR side: 128.2 wsXMR = 1.282e10 raw
cbBTC side: 0.50 cbBTC  = 5.0e7 raw
L ≈ sqrt(1.282e10 × 5.0e7) ≈ 8.0e8
```

So a hypothetical \$250k total-trusted-liquidity activation target is around `2.0e9` full-range-equivalent `L` at those prices. Again, this is only an order-of-magnitude example; concentrated liquidity must be discounted.

## Base-specific risks

- cbBTC is an upgradeable Coinbase-custodied asset with issuer freeze/blacklist risk.
- cbBTC is high-value and low-unit-count collateral; all raw contract amounts must respect the 8-decimal/`1e10` normalization boundary.
- Base block production is fast, but the TWAP windows are time-based rather than block-count-based. Observation cardinality still must be mature enough for all three windows.
- Because cbBTC has a high unit price, small rounding errors in raw units can be economically meaningful. Tests explicitly exercise the 8-decimal scaling path.

## Deploy command

```bash
cd ethereum
PRIVATE_KEY=<deployer-key> \
BASE_RPC_URL=<base-rpc> \
ENDOGENOUS_MIN_LIQUIDITY=<conservative-L-floor> \
forge script script/DeployBase.s.sol:DeployBase \
  --rpc-url "$BASE_RPC_URL" --broadcast --verify -vvvv
```

Optional explicit parameters:

```bash
MIN_THRESHOLD=<18dec-normalized-floor>
KICK_BOND_MIN=<18dec-normalized-bond-floor>
```

For a dry run:

```bash
ENDOGENOUS_MIN_LIQUIDITY=<conservative-L-floor> \
PRIVATE_KEY=<deployer-key> \
npm run deploy:dry:base
```

---

# 6. Post-deployment activation checklist

1. Verify that the manifest contains the correct wsXMR/collateral pool and nonzero `endogenousRisk.minLiquidity`.
2. Verify `minThreshold` is nonzero and economically meaningful in collateral units.
3. Confirm the pool cardinality increase transaction succeeded.
4. Seed wsXMR/collateral liquidity, including the protocol co-LP liquidity the deployment is designed around. Treat that co-LP depth as trusted/circular security, not independent manipulation resistance.
5. Wait long enough for all three windows to represent real trading history.
6. Read `getEndogenousRisk()` on the hub:
   - `active` should become true only after sufficient total harmonic and current liquidity exists;
   - `harmonicLiquidity` is the effective activation liquidity: the weakest window harmonic liquidity capped by current active liquidity, with co-LP included;
   - `mintThreshold` should reflect the highest window at 150%;
   - `liquidationThreshold` should reflect the lowest window at 120%.
7. Monitor `isVaultLiquidatable(vault)` rather than relying on LP self-declared threshold coverage.
8. Keep watching auction liquidity. The endogenous trigger does not guarantee competitive bids, especially while auctions are whole-debt only.

# 7. Fork-test coverage

The chain-specific endogenous suites exercise the real collateral tokens and chain AMM factories:

- `test/BnbEndogenousRiskTest.t.sol` — real QQQB on BNB mainnet fork;
- `test/BaseEndogenousRiskTest.t.sol` — real cbBTC on Base mainnet fork, including 8-decimal normalization.

They cover:

- activation only above the configured liquidity floor;
- market-priced mint admission replacing the static dust floor;
- short-window manipulation failing to trigger liquidation;
- sustained multi-window price movement enabling liquidation;
- conservative mint-side selection of the highest window;
- trusted co-LP liquidity inclusion, accurate add/remove tracking, and current-liquidity capping of stale historical samples;
- post-reveal mint completion surviving liquidation;
- executed atomic burn refunds surviving liquidation.
