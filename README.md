# ⛴️ WrapSynth

**A trust-minimized ferry for Monero on Solana. wsXMR is backed by Wrapped SOL collateral in LP vaults; atomic mint/burn execution is enforced by Ed25519 key-reveal swaps verified on-chain, and collateral risk is gated by the protocol's own endogenous wsXMR/WSOL market — no Chainlink, no Pyth, no trusted price operator anywhere.**

🌐 **[wrapsynth.com](https://wrapsynth.com)**

WrapSynth provides permissionless access between Monero's private monetary network and Solana's public liquidity markets. wsXMR itself is a publicly observable Solana asset: the Monero leg provides privacy properties, but those properties do not automatically transfer to wsXMR or subsequent Solana transactions. Users swap XMR for wsXMR through atomic-swap mechanics enforced on-chain: LPs post collateral, mint/burn settlement is gated by Ed25519 secret reveals verified on-chain, and timeout-based collateral slashing protects both sides.

**The protocol uses no trusted third-party oracle.** Atomic execution is price-independent. Collateral risk is separate: once the deployment's own wsXMR/WSOL pool has enough sustained readable liquidity, its multi-window TWAP gates minting and liquidation triggers. The endogenous pool oracle never sets a collateral seizure price — Dutch auctions remain the execution-price discovery mechanism. Before activation, the protocol runs in hard-capped static/bootstrap fallback mode.

---

## 🚀 Status: Solana devnet live — mainnet-beta track

- ✅ **Solana program deployed on devnet** — `5UmY1AfkRhtZ7KtdpjuAfvHkc5sjkjCuhadaWFhi6FPN` (sBPFv3), protocol initialized, minimally pool-seeded, and devnet LP/keeper/liquidator services live
- ✅ Full lifecycle verification: Rust unit tests, 19-test localnet lifecycle suite, LP-server unit tests
- ✅ F1–F4 mainnet-readiness audit blockers remediated and regression-tested
- 🔄 Mainnet-beta launch gates in progress — see [`docs/MAINNET_BETA_RUNBOOK.md`](./docs/MAINNET_BETA_RUNBOOK.md)
- 📦 EVM (BNB/Base/Ethereum/Robinhood) implementation retained in `ethereum/` as a hardened reference — **not the live track** (see below)

### Why Solana — and why the multi-chain EVM plan is parked

The original strategy was parallel wsXMR deployments across many EVM chains, each with its own collateral asset. Two hard realities killed it:

1. **The endogenous oracle only works if liquidity is concentrated.** The protocol's manipulation resistance is literally measured in pool depth: the TWAP activation floors, manipulation-cost scaling, and circularity haircuts all derive security from one deep, sustained, time-weighted pool. Splitting the same wsXMR liquidity across four chains means four shallow pools — each one cheaper to manipulate, each one failing activation. There is no bridging the security budget across chains; the oracle's armor *is* concentrated liquidity. One chain, one deep pool, one real market.
2. **EVM token approvals are terrible UX and a real phishing surface.** Every collateral or wsXMR movement on EVM is a two-step `approve` + act dance — extra transactions, extra confirmations, infinite-approval prompts users are trained to blindly sign, and approval-drain scams as a permanent tax on every user. Solana's account model needs none of it: programs are delegated exactly the token accounts a transaction touches, in that transaction, atomically.

Solana also gets us native Ed25519 verification (the exact curve Monero uses), sub-second finality for the interactive mint/burn handshakes, and transaction costs low enough that keeper infrastructure can actually be permissionless.

The EVM implementation in `ethereum/` stays in the repo: it is a complete, hardened, regression-tested implementation of the same protocol design, and the audit history written against it informed the Solana port. If a future chain concentration argument ever favors an EVM venue, the work is not wasted — but it is not maintained as a live deployment target.

### Why no trusted third-party oracle

- RedStone public pull gateways are being sunset; Pyth Hermes requires a paid key
- Third-party XMR feeds are a censorship and availability liability for a privacy protocol
- Atomic completion/refund correctness does not depend on external prices
- Collateral risk still needs objective market pricing in a fungible issuance network; the protocol sources that pricing endogenously from its own deep pool rather than a trusted feed operator

Market prices are used conservatively: multi-window endogenous pricing decides when new risk may be created or challenged, while auctions decide the actual collateral execution price.

---

## 🏗️ Architecture (Solana)

The protocol is a single Anchor program (`solana/anchor-program/programs/wrapsynth-vault-manager`) with all state in PDAs:

- **GlobalState** — protocol config, wsXMR mint (Token-2022, 8 decimals like XMR), bootstrap caps, authority transfer governance
- **Vault PDAs** — one per LP; hold WSOL collateral in vault escrow token accounts, track normalized debt via the global debt index
- **MintRequest / BurnRequest PDAs** — interactive atomic handshakes keyed by user + client-chosen request id; secrets are Ed25519 scalars verified on-chain (`scalarMultBase(secret)` against the commitment), binding settlement to the same key material used on the Monero side
- **MarketPool** — the protocol-owned constant-product wsXMR/WSOL pool with multi-window TWAP ring buffers; co-LP positions deploy vault collateral paired with user wsXMR through on-chain escrowed request/fulfill
- **Auction / backstop** — bonded permissionless kicks, grace cures, Dutch ascending collateral-share auctions, vault freeze + reauction/backstop escape hatches
- **PendingReturns** — pull-payment collateral refunds so push failures can never trap settlement paths

Off-chain infrastructure (`solana/lp-server/`): the headless LP daemon (mints, burns, Monero wallet management, secret recovery), the peg/arbitrage keeper defending the pool price, the permissionless liquidator unwinding kicked vaults, and cranks.

Collateral is canonical **Wrapped SOL** (NATIVE_MINT, 9 decimals) — no share tokens, no yield wrappers, no `convertToAssets`.

---

## 📖 How It Works

### Minting (XMR → wsXMR)

1. **`initiate_mint`** — user posts a claim commitment (Ed25519 point), griefing deposit, and slippage bounds; the vault must have enough free collateral for the mint key bond at the effective coverage threshold
2. User sends XMR to the LP's shared Monero address
3. **`set_mint_ready`** — LP confirms XMR receipt on-chain; the vault's key bond locks at `par × 110%`
4. **`finalize_mint`** — user reveals the secret scalar; the program verifies the commitment, mints wsXMR (minus the LP's mint fee), and refunds the deposit

### Burning (wsXMR → XMR)

1. **`request_burn`** — user locks wsXMR and posts a hash commitment with their Monero destination; the vault locks proportional par collateral plus the burn reward, and a deadline starts
2. **`propose_hash`** — LP posts its secret commitment and Monero public keys, then sends XMR to the shared burn address
3. The user independently verifies amount, destination, commitment/key binding, and confirmations, then calls **`confirm_monero_lock`**
4. **`finalize_burn`** settles with the LP secret reveal, burning the wsXMR and releasing collateral at par
5. Escape hatches: **`abort_burn`** (clean unwind), **`claim_slashed_collateral`** / **`force_settle_burn`** (LP missed deadline → user seizes locked collateral), **`redeem_par`** (atomic pro-rata exit during liquidation)

### Liquidation (no trusted third-party oracle)

- **`kick(vault)`** — anyone may post a bond to challenge a vault below its liquidation coverage. During grace, the LP can cure by objectively restoring coverage; bonds refund on every cure outcome
- **`open_auction(vault)`** — after grace, in-flight burns settle and co-LP positions unwind so offered collateral is clean; the Dutch collateral share ascends 5% → 100%
- **`bid(vault)`** — pay the vault's whole wsXMR debt, receive X(t)% of the offered collateral; abandoned-burn liability is preserved exactly so auctions can't deadlock
- **No bid** — the vault freezes (never drains); `reauction` retries once, `backstop_vault` lets a healthy LP assume debt + collateral

### For Liquidity Providers

1. Create a vault (`provision-vault.js` handles creation, threshold, fee metrics, deposit)
2. Terms: `set_threshold` (collateral per wsXMR floor), `set_vault_market_metrics` (mint fee / burn reward bps), `set_min_burn_amount`, timeouts
3. Optionally deploy collateral into the co-LP pool — direct opens are LP-only and bootstrap-gated; user-requested positions carry oracle credit once the pool is TWAP-mature
4. Run the LP server to serve mint/burn automatically, including secret recovery and kick defense

---

## 🔐 Security

### Review history

The protocol design has been through multiple rounds of security review on both the EVM reference and the Solana port, with all critical/high findings resolved and regression-tested. The Solana program additionally remediated the December 2026 mainnet-readiness audit (F1–F4: close-request griefing/secret-sweep races, abandoned-burn auction deadlock, liquidation account-shape mismatches, deployment tooling gaps). See `AGENTS.md` for the detailed remediation history and `docs/MAINNET_BETA_RUNBOOK.md` for launch gates.

### Honest risk disclosure

⚠️ This is early-stage protocol software:

- No formal verification or third-party audit certification yet
- While endogenous pricing is inactive, static/bootstrap caps and LP thresholds are the only collateral floor — weaker than full market-priced enforcement; launch sizing must respect this
- The endogenous pool oracle can still be manipulated if canonical liquidity is insufficient or honest participants fail to defend the pool during challenge windows
- Backing XMR is controlled by independent LPs off-chain; collateral compensates for nonperformance but cannot physically prevent LP theft or key loss
- LP-side Monero payment confirmation is off-chain; protection is economic (slashing), not cryptographic proof of XMR transfer
- wsXMR is publicly observable on Solana; holding or transacting it does not inherit Monero's transaction-privacy guarantees
- **LP liveness is assumed** — a live LP always reveals inside its claim window; an outage past the window forfeits the key bond even for phantom deposits, because the chain cannot distinguish real deposits from phantom ones
- Use amounts you can afford to lose

---

## 🛠️ Development

### Solana program

```bash
cd solana/anchor-program
anchor build          # production sBPFv3 (Agave 4.4.2 toolchain — see AGENTS.md)
cargo test            # host unit tests
# localnet lifecycle suite — see AGENTS.md for the exact test-lifecycle invocation
```

### LP server / keepers

```bash
cd solana/lp-server
node server.js                  # headless LP daemon (env-configured, see scripts/)
node scripts/pegBot.js          # peg keeper (dry-run unless PEG_DRY_RUN=0)
node scripts/liquidator.js      # permissionless liquidation keeper
```

### Frontend

```bash
cd frontend
node serve.mjs                    # pure ES modules, no build step
```

### EVM reference implementation (legacy)

```bash
cd ethereum
forge build && forge test       # hardened reference — not a live deployment track
```

---

## 📁 Repo Layout

```
wrapsynth/
├── solana/
│   ├── anchor-program/         # THE protocol — Anchor program, deploy/setup/seed scripts, lifecycle tests
│   ├── client/                 # Node client library
│   ├── lp-server/              # LP daemon, peg keeper, liquidator, cranks
│   └── frontend/               # browser SDK inputs (bundled into frontend/js/solana/sdk.js)
├── frontend/                   # Web app (wrapsynth.com)
├── ethereum/                   # legacy EVM reference implementation (parked — see above)
├── lp-server-js/               # legacy EVM LP daemon (parked)
└── docs/                       # Solana runbooks + invariant review; EVM-era docs marked historical
```

---

## 🔮 Roadmap

The strategy is **one chain, one deep pool**: concentrate all wsXMR liquidity on Solana where the endogenous oracle's manipulation resistance actually scales, prove the capped beta, then scale depth.

| Venue | Collateral | Status |
|---|---|---|
| **Solana** | Wrapped SOL | ✅ **Devnet live** — mainnet-beta launch gates in progress |
| BNB / Base / Ethereum / Robinhood (EVM) | QQQB / USDC / DAI / SPY | 📦 Parked — hardened reference implementation retained in `ethereum/`, not a live track |

- 🔄 Solana mainnet-beta capped launch (48h-timelocked multisig authority, independent keepers)
- 🔄 LP onboarding + deeper pool liquidity toward endogenous oracle activation
- ⏳ Third-party audit + bug bounty ahead of broader scaling

---

## 📚 Documentation

- [Solana mainnet beta runbook](./docs/MAINNET_BETA_RUNBOOK.md) — launch gates and operations
- [Solana invariant review](./docs/SOLANA_CDP_INVARIANTS.md)
- [Devnet soak operations](./docs/DEVNET_SOAK_OPERATIONS.md)
- [Sequence diagrams](./docs/sequenceDiagrams.md) — mint/burn/auction flows
- `AGENTS.md` — verification commands, deployment facts, remediation history (dense, operational)
- Historical/EVM-era design records: [endogenous hardening spec](./docs/ENDOGENOUS_ORACLE_HARDENING_SPEC.md), [CDP+TWAP decision record](./docs/CDP_TWAP_DECISION.md), [EVM deployment parameters](./docs/ENDOGENOUS_CDP_BNB_BASE.md), [auction design](./docs/AUCTION_LIQUIDATION.md), [oracle-free migration spec](./docs/ORACLE_FREE_MIGRATION_SPEC.md)
- [Ethereum contracts (legacy reference)](./ethereum/README.md)

---

## ⚠️ Disclaimer

Experimental protocol software provided "as is." It has undergone security review but not formal third-party audit certification or formal verification. The developers assume no liability for losses. Interact at your own risk.

## 💜 Donations

If you find WrapSynth useful, consider supporting the project:

**XMR:** `83PvXnBHDNmN4TtRdKXMr4Vq1uHerTthZDRjrTG4hMUyeLSd7pNYwM31eCmDdX9D3F61FsdA2XvTmT92eQzqWFwR9CJ4gb8`

---

## 📄 License

MIT

---

Built with ❤️ for fungibility, permissionless access, and decentralization

## Solana product requirements

See `docs/PRODUCT_REQUIREMENTS.md`.
