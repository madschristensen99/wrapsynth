# wsXMR Solana product requirements

This file is the product-intent baseline for reviews and audits. Any design,
code, or audit finding that conflicts with it must be called out explicitly
rather than silently treated as an implementation detail.

## Trading and liquidity

1. wsXMR must be publicly tradable on Solana from launch day.
2. The primary external venue is a full-range Raydium CPMM wsXMR/WSOL pool.
3. wsXMR must be routable through Jupiter on mainnet once external liquidity
   exists.
4. PumpSwap may be operated as a secondary distribution venue behind an
   explicit deployment flag. PumpSwap is never a protocol price source because
   it does not retain a suitable on-chain price-observation history.
5. Auction bidders and liquidators must be able to source wsXMR from external
   venues rather than being required to pre-hold the entire vault debt.
6. The protocol-owned internal constant-product `MarketPool` remains the co-LP
   venue and the future endogenous-oracle input. It is not the intended public
   trading venue and must not be presented as a substitute for external DEX
   liquidity.

## Internal-market rationale

The internal pool exists because the program controls its exact transition
semantics: every swap/liquidity transition accrues pre-transition price and
liquidity state, liquidity is measured with the harmonic/minimum-side gate, and
those observations are directly tied to mint/liquidation safety. This is a
stronger requirement than merely having an AMM price. External venues may still
be used for trading, arbitrage inventory, liquidation sourcing, and — in a
future reviewed design — oracle observations where their on-chain observation
buffers are sufficiently long and manipulation-resistant.

## Review rule

Every review, audit, deployment rehearsal, and launch checklist must check the
system against this file. In particular, absence of external liquidity is a
product defect even if the internal pool and program accounting are internally
consistent.
