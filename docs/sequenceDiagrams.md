# wsXMR Sequence Diagrams — Endogenous-CDP Protocol

No flow reads a trusted third-party oracle or requires a price-push transaction.
Collateral-unit quantities below come from the vault's LP-declared threshold floor,
the stricter endogenous coverage threshold when active, a negotiated counterparty
term, or the pool's own `slot0`/TWAP state. "Threshold" in these diagrams means an
accounting rate in collateral units, not a protocol-verified solvency line.

## Contents

1. [Pool Initialization](#1-pool-initialization)
2. [Vault Setup](#2-vault-setup)
3. [Mint Flow (XMR → wsXMR)](#3-mint-flow-xmr--wsxmr)
4. [Burn Flow (wsXMR → XMR)](#4-burn-flow-wsxmr--xmr)
5. [Kick → Dutch Auction Liquidation](#5-kick--dutch-auction-liquidation)
6. [Co-LP Open / Unwind](#6-co-lp-open--unwind)
7. [Timeout & Slash Paths](#7-timeout--slash-paths)

---

## 1. Pool Initialization

Deploy-time only. The deployer seeds the pool's starting tick from live
off-chain quotes — a deploy-time market price, not a protocol oracle.

```mermaid
sequenceDiagram
    participant D as Deployer
    participant R as wsXMRLiquidityRouter
    participant PM as V3 PositionManager
    participant P as Pool (collateral/wsXMR)

    D->>R: initializePoolWithPrice(xmrPrice, collateralPrice)
    R->>R: compute sqrtPriceX96 from supplied quotes
    R->>PM: createAndInitializePoolIfNecessary(token0, token1, fee, sqrtPriceX96)
    PM-->>P: pool created + initialized
```

## 2. Vault Setup

```mermaid
sequenceDiagram
    participant LP
    participant H as wsXmrHub (VaultFacet)

    LP->>H: createVault()
    LP->>H: depositCollateral(rawAmount)
    H->>H: collateralShares += raw × collateralScale (18-dec normalized)
    LP->>H: setThreshold(thresholdSharesPerWsxmr)
    LP->>H: setMaxMintWsxmr(cap) — optional
    LP->>H: setVaultMarketMetrics(mintFeeBps, burnRewardBps)
    LP->>H: setMintGriefingDeposit(amount)
```

The declared threshold is the vault owner's collateral-unit quote/floor. Once the
endogenous engine is active, new mint coverage uses the stricter of that quote and
the highest-window 150% market-priced threshold. Liquidation uses the weakest-window
120% market-priced threshold. A self-declared quote alone never proves solvency.

## 3. Mint Flow (XMR → wsXMR)

```mermaid
sequenceDiagram
    participant U as User
    participant H as wsXmrHub (MintFacet)
    participant LP as LP Server
    participant X as Shared XMR Address

    U->>H: initiateMint(lpVault, xmrAmount, wsxmrAmount, claimCommitment, userPubKey){griefingDeposit}
    H->>H: capacity: (debt+pending+mint) × effectiveThreshold ≤ free collateral
    H-->>U: requestId

    LP->>H: provideLPKey(requestId, lpSpendPub, lpViewPub)
    H->>H: pendingDebt += wsxmrAmount

    LP->>LP: shared address = user pub + LP pub (2-of-2)
    U->>X: send XMR
    LP->>X: verify deposit (check_tx_key / view-only scan)

    LP->>H: setMintReady(requestId)
    H->>H: thresholdAtReady = effective coverage threshold at ready time
    H->>H: re-price/lock key bond = par × 110% (par = wsxmr × thresholdAtReady/1e8)

    U->>H: finalizeMint(requestId) — reveals secret
    H->>H: verify scalarMultBase(secret) == claimCommitment
    H-->>U: mint wsXMR (minus mintFeeBps → LP)
    H->>H: release key bond; debt += wsxmrAmount; pendingDebt -= wsxmrAmount
    LP->>X: sweep XMR (secret + lpSecret = full spend key)
```

## 4. Burn Flow (wsXMR → XMR)

```mermaid
sequenceDiagram
    participant U as User
    participant H as wsXmrHub (BurnFacet)
    participant LP as LP Server

    U->>H: requestBurn(lpVault, wsxmrAmount, xmrAmount, secretHash, claimCommitment, pubs)
    H->>H: reject non-canonical/non-prime-order payout keys and burns below max(0.01, vault minimum, debt/50)
    H->>H: thresholdAtRequest = effective coverage threshold at request time
    H->>H: ammPriceAtRequest = lowest usable program-pool 2h/6h/24h average (zero if unavailable)
    H->>H: lock ∝ par collateral (~1.3 × free × wsxmr/debt cap) + reward
    H->>H: burn user's wsXMR

    LP->>H: proposeHash(requestId, secretHash, lpPubs)
    LP->>LP: send XMR to user's destination
    U->>H: commitBurn / LP->>H: confirmMoneroLock
    LP->>H: finalizeBurn(requestId) — reveals secret
    H->>H: verify hash(secret) == secretHash
    H->>H: lockedCollateral → LP; reward → pendingReturns[user]
    H->>H: debt -= wsxmrAmount
    U->>H: withdrawReturns(collateralToken)
```

## 5. Kick → Dutch Auction Liquidation

```mermaid
sequenceDiagram
    participant K as Kicker
    participant H as wsXmrHub (liquidation facets)
    participant LP as Vault LP
    participant B as Bidder
    participant N as New LP (backstop)

    K->>H: kick(vault) {bond}
    H->>H: phase = GRACE; emit KickStarted

    alt LP responds during GRACE
        LP->>H: depositCollateral(amount) OR repayDebt(amount)
        H->>H: cancel only if coverage is restored; otherwise kick survives
        H->>H: on cancel emit KickCancelled; bond → LP
    else grace expires
        K->>H: openAuction(vault)
        H->>H: settle in-flight burns; unwind co-LP positions
        H->>H: offeredCollateral = free collateral; phase = OPEN_DELAY → ACTIVE
        loop Dutch collateral offer 5% → 100%
            alt partial endogenous fill (FULL_ACTIVE kick only)
                B->>H: bid(vault, wsxmrAmount) — pays chosen debt slice
                H-->>B: X(t)% of proportional collateral slice
            else whole-debt/final fill
                B->>H: bid(vault) — pays full remaining wsXMR debt
                H-->>B: X(t)% of remaining offeredCollateral slice
            end
            H->>H: kicker chip paid; unoffered slice remainder stays LP equity outside auction
            note over H: final fallback clearing at X* ≤ 80% ⇒ wrongful kick, bond → LP
            note over H: objectively triggered endogenous kicks are not reclassified ex post
        end
    else no bids by auctionEnd
        H->>H: phase = FROZEN; bond → kicker back
        note over H: frozen vault never drains — only rescue paths
        K->>H: reauction(vault) — one retry of price discovery
        N->>H: backstopVault(oldVault) — healthy LP assumes debt + collateral
    end
```

## 6. Co-LP Open / Unwind

Direct `userOpenCoLP` is LP-only. Third-party users escrow wsXMR on-chain and the
LP fulfills the request; there is no HTTP quote channel. Oracle-eligible full-range
co-LP is an explicit opt-in path whose bounded oracle credit is removed immediately
when unbonding starts.

```mermaid
sequenceDiagram
    participant U as User
    participant H as wsXmrHub (co-LP facets)
    participant LP as LP Server
    participant R as LiquidityRouter
    participant P as V3 Pool

    alt third-party user request path
        U->>H: requestCoLP(lpVault, wsxmrAmount, deadline)
        H->>H: escrow user's wsXMR; emit CoLPRequested
        LP->>H: fulfillCoLP(requestId, collateralAmount, referenceTick)
        H->>H: verify request, deadline, spot/reference deviation, vault capacity
    else LP direct/bootstrap path
        LP->>H: userOpenCoLP(lpVault, wsxmrAmount, collateralAmount, deadline)
    end

    H->>R: mintConcentratedPosition(... range/full-range params ...)
    R->>P: slot0() → current tick; mint NFT position
    R-->>H: (tokenId, collateralConsumed, wsxmrConsumed)
    H->>H: track deployedCollateral/deployedWsxmr + position metadata

    U->>H: unwindCoLP(tokenId, deadline) after required delay
    H->>R: drainPosition(tokenId, slipBps)
    R->>P: burn liquidity; spot-derived slippage floor
    R-->>H: (collateralOut, wsxmrOut)
    H->>H: collateral leg → vault collateralShares; user wsXMR leg → pendingReturns[user]
```

## 7. Timeout & Slash Paths

```mermaid
sequenceDiagram
    participant U as User
    participant H as wsXmrHub
    participant LP

    note over U,H: Mint — LP keyed but never setMintReady
    U->>H: cancelMint(requestId) after timeout → KEY_CANCELLED
    alt LP reveals lpSecret within claim window + SECRET_RACE_GRACE
        LP->>H: abandonKeyProvidedMint(requestId, lpSecret)
        H-->>LP: griefing deposit (and user recovers XMR)
    else window + grace expires
        U->>H: reclaimParkedDeposit(requestId)
        H-->>U: deposit + key bond slashed at thresholdAtReady par
    end

    note over U,H: Mint — READY but user never finalizes
    note over H: cancelMint opens only at timeout + SECRET_RACE_GRACE so a late reveal cannot be invalidated with its secret public
    U->>H: cancelMint(requestId) → EXPIRED_READY
    alt LP claims in window + SECRET_RACE_GRACE (reveals lpSecret)
        LP->>H: claimGriefingDeposit → deposit to LP, bond released
    else
        U->>H: sweepUnclaimedExpiredMint(requestId)
        H-->>U: deposit + key bond slashed at par
    end

    note over U,H: Burn — LP proposed but user never confirmed
    note over H: for BURN_CHOICE_WINDOW after deadline only the requester chooses the exit
    alt user chooses wsXMR refund
        U->>H: resolveDeclinedProposal(requestId, userSecret)
        H-->>U: re-mint wsXMR; userSecret stored for LP sweep-back
    else user chooses collateral at market
        U->>H: settleDeclinedAtMarket(requestId, userSecret)
        H->>H: price = min(ammPriceAtRequest, current lowest usable 2h/6h/24h pool average)
        H-->>U: amount × price × 0.99 collateral (capped at par) → pendingReturns
    else choice window expires
        LP->>H: abandonProposedBurn(requestId)
    end

    note over U,H: Burn — LP committed but never finalizes
    U->>H: claimSlashedCollateral(requestId) after deadline + finalize grace
    H-->>U: locked collateral at thresholdAtRequest par (wsXMR stays burned)
    alt user absent after choice window
        Anyone->>H: parkExpiredCommit(requestId)
        H->>H: free slot/excess lock; keep par claim reserved
    end
    alt claim uncollected for SLASH_CLAIM_EXPIRY + SECRET_RACE_GRACE
        Anyone->>H: expireSlashClaim(requestId)
        H->>H: unclaimed reservation returns to vault
    end

    note over U,H: Burn — LP never proposes
    U->>H: forceSettleBurn(requestId) after timeout
    H-->>U: par collateral at thresholdAtRequest (no reward)
    alt requester absent after BURN_CHOICE_WINDOW
        Anyone->>H: abortBurn(requestId)
        H-->>U: wsXMR re-minted to the original requester
    end
```
