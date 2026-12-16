// mintPipeline.js — LP mint state machine for the Solana program.
//
// Mirrors lp-server-js processMint/finalizeMint exactly, adapted for Solana:
//   event-driven (EVM)        →  getProgramAccounts scan per tick
//   hub.getMintRequest        →  decoded MintRequest account
//   provideLPKey/setMintReady →  provide_lp_key/set_mint_ready (same semantics)
//   finalizeMint              →  finalize_mint after user SecretRevealed
//   sweepMintDeposit          →  unchanged (pure Monero)
//
// Crash-safety invariants (same as EVM):
//   - lpSecret is persisted BEFORE provide_lp_key is broadcast
//   - every stage re-reads on-chain status before acting (restart-safe)
//   - if lp keys are already on-chain, recover the persisted lpSecret — never
//     generate a second secret for the same request

import { PublicKey, SystemProgram, ComputeBudgetProgram } from '@solana/web3.js';
import {
  TOKEN_2022_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountInstruction,
} from '@solana/spl-token';
import { Transaction } from '@solana/web3.js';
import { keccak_256 } from '@noble/hashes/sha3';
import crypto from 'crypto';
import { secrets, accounts } from '../../client/client.js';
import * as moneroCrypto from '../moneroCrypto.js';
import * as moneroWallet from '../moneroWallet.js';
import { cfg } from './config.js';
import { Alerter } from './alerts.js';
import { recoverSecretFromTxHistory } from './secretRecovery.js';
import {
  deriveMintLpSecret,
  loadLpSecretSeed,
  SECRET_DERIVATION,
} from './deterministicSecrets.js';
import { sendAndConfirm } from '../../client/connection.js';
import { bigintSqrt, deployedBackingTwap } from '../../client/marketMath.js';

const ACTIVE = new Set(['pending', 'keyProvided', 'ready', 'secretRevealed']);
// Terminal mints are scanned too: completed does not imply swept. The user can
// reveal+finalize atomically (or simply finalize before the next poll), so the
// LP must recover sweeps from terminal account state exactly like the EVM
// startupSweepFinalizedMints path does from MintFinalized events.
const SCAN = new Set([...ACTIVE, 'completed']);
const DONE = new Set(['completed', 'cancelled', 'keyCancelled', 'expiredReady']);
const CU = (u) => ComputeBudgetProgram.setComputeUnitLimit({ units: u });

const hex = (arr) => Buffer.from(arr).toString('hex');
/** LE scalar bytes → big-endian hex for sweepMintDeposit's BigInt() path. */
const leToBeHex = (bytes) => '0x' + Buffer.from(bytes).reverse().toString('hex');

export class MintPipeline {
  constructor({ client, vault, store, log = console.log }) {
    this.client = client;
    this.vault = vault;
    this.store = store;
    this.log = log;
    this.inFlight = new Map(); // requestIdHex → Promise
    this.tracked = new Map();  // requestIdHex → metadata for /mints endpoint
    this.alerter = new Alerter({
      log,
      webhookUrl: cfg.alertWebhookUrl,
      repeatMs: cfg.alertRepeatMs,
    });
  }

  async tick() {
    const reqs = await this.client.fetchRetry(() =>
      this.client.scanMintRequests(this.vault, SCAN)
    );
    const liveIds = new Set();
    for (const { pubkey, request } of reqs) {
      liveIds.add(pubkey.toBase58());
      this.maybeProcess(pubkey, request);
    }
    // Fourfold Critical-2: client-chosen request ids can collide across users.
    // Keying is strictly by PDA so collisions cannot reuse secrets, but a live
    // collision is itself an attack signal.
    {
      const byReqId = new Map();
      for (const { pubkey, request } of reqs) {
        const rid = hex(request.requestId);
        if (byReqId.has(rid) && byReqId.get(rid) !== pubkey.toBase58()) {
          this.log(`[mint SECURITY] request-id collision across live PDAs ${byReqId.get(rid)} / ${pubkey.toBase58()} (id ${rid.slice(0, 12)}…) — serving strictly by PDA`);
        }
        byReqId.set(rid, pubkey.toBase58());
      }
    }
    await this.reconcileVanished(liveIds);
    // prune finished entries from tracked
    for (const id of this.tracked.keys()) {
      if (!liveIds.has(id)) {
        // still tracked but no longer returned by scan — check status once
        const e = this.tracked.get(id);
        if (e.finalStatus && DONE.has(e.finalStatus)) this.tracked.delete(id);
      }
    }
  }

  async reconcileVanished(liveIds) {
    const now = Date.now();
    for (const [id, entry] of Object.entries(this.store.data || {})) {
      if (liveIds.has(id) || this.inFlight.has(id)) continue;
      if (!entry?.lpSecret || !entry?.pda) continue;
      if (entry.swept || entry.sweepStatus === 'swept' || entry.vanishedNoSecret) continue;
      if (entry.sweepNextAttemptAt && entry.sweepNextAttemptAt > now) continue;

      const pda = new PublicKey(entry.pda);
      let revealedBuf = entry.recoveredSecretHex ? Buffer.from(entry.recoveredSecretHex, 'hex') : null;
      if (!revealedBuf) {
        const info = await this.client.fetchRetry(() => this.client.conn.getAccountInfo(pda)).catch(() => undefined);
        if (info === undefined) continue; // transient RPC failure
        if (info !== null) {
          // Account still exists on-chain (e.g. cancelled after vault liquidation with revealed secret).
          try {
            const req = await this.refreshReq(pda);
            const rev = Buffer.from(req.revealedSecret || []);
            if (rev.length === 32 && !rev.equals(Buffer.alloc(32))) {
              revealedBuf = rev;
              this.store.set(id, { recoveredSecretHex: rev.toString('hex') });
            } else {
              const st = accounts.statusName(req.status);
              if (DONE.has(st)) this.store.set(id, { status: st, vanishedNoSecret: true });
              continue;
            }
          } catch {
            continue;
          }
        } else {
          // PDA vanished (closed) before sweep finished — recover secret from tx history.
          const found = await recoverSecretFromTxHistory({
            connection: this.client.conn,
            programId: this.client.programId,
            pda,
            instructionNames: ['reveal_secret'],
          }).catch((e) => {
            this.log(`[mint ${id.slice(0, 8)}] tx-history secret recovery failed: ${e.message ?? e}`);
            return undefined;
          });
          if (found === undefined) continue;
          if (found?.secret) {
            revealedBuf = found.secret;
            this.store.set(id, {
              recoveredSecretHex: Buffer.from(found.secret).toString('hex'),
              recoveredSecretTx: found.signature,
            });
            this.log(`[mint ${id.slice(0, 8)}] recovered revealed_secret for closed PDA from tx ${found.signature}`);
            await this.alerter.alert(
              `mint-vanished-recovered:${id}`,
              `CRITICAL: MintRequest PDA ${entry.pda} closed before sweep; recovered revealed_secret from tx ${found.signature} and retrying sweep`,
            );
          } else {
            const risky = ['ready', 'secretRevealed', 'completed'].includes(entry.status);
            if (risky) {
              await this.alerter.alert(
                `mint-vanished-unrecovered:${id}`,
                `CRITICAL: MintRequest PDA ${entry.pda} (last status=${entry.status}) vanished before sweep and reveal_secret was not found in recent tx history — manual inspection required`,
              );
              this.store.set(id, {
                sweepStatus: 'vanished-unrecovered',
                sweepNextAttemptAt: now + cfg.sweepRetryMaxMs,
              });
            } else {
              this.store.set(id, { vanishedNoSecret: true });
            }
            continue;
          }
        }
      }

      const meta = this.tracked.get(id) || { pda: entry.pda, status: 'completed' };
      await this.sweepIfNeeded(id, pda, { revealedSecret: revealedBuf }, meta, { terminal: true });
    }
  }

  maybeProcess(pda, req) {
    const id = pda.toBase58(); // PDA-keyed: Fourfold Critical-2
    if (this.inFlight.has(id)) return;
    const p = this.process(id, pda, req)
      .catch((e) => this.log(`[mint ${id.slice(0, 8)}] error: ${e.message ?? e}`))
      .finally(() => this.inFlight.delete(id));
    this.inFlight.set(id, p);
  }

  async process(id, pda, req) {
    const status = accounts.statusName(req.status);
    // Fourfold belt-and-braces: permanent on-chain request accounts make PDA
    // reinitialization impossible, so a terminal ledger entry must never
    // coexist with an early-phase live request at the same PDA. If it does —
    // ledger corruption, migration artifact, or an impossible chain state —
    // refuse to engage rather than risk any secret reuse.
    {
      const existing = this.store.get(id);
      if (existing && DONE.has(existing.status) && !DONE.has(status)) {
        this.log(`[mint ${id.slice(0, 8)}] SECURITY REFUSAL: terminal ledger entry (${existing.status}) but live status ${status} — refusing to serve`);
        return;
      }
    }
    const meta = this.tracked.get(id) || {};
    meta.status = status;
    meta.xmrAmount = req.xmrAmount.toString();
    meta.wsxmrAmount = req.wsxmrAmount.toString();
    meta.recipient = req.recipient.toBase58();
    meta.initiator = req.initiator.toBase58();
    meta.timeout = Number(req.timeout.toString());
    meta.pda = pda.toBase58();
    meta.lastSeenAt = Date.now();
    this.tracked.set(id, meta);

    // Persistent lifecycle ledger. Writes only occur on transitions/new requests —
    // the JSON store is also the crash-recovery record for secrets and sweeps.
    const prior = this.store.get(id);
    if (!prior || prior.status !== status || prior.pda !== meta.pda) {
      this.store.set(id, {
        status,
        pda: meta.pda,
        lastSeenAt: meta.lastSeenAt,
        xmrAmount: meta.xmrAmount,
        wsxmrAmount: meta.wsxmrAmount,
      });
    }

    switch (status) {
      case 'pending':
        return this.provideKeys(id, pda, req, meta);
      case 'keyProvided':
        return this.awaitDepositAndReady(id, pda, req, meta);
      case 'ready':
        // waiting for the user to reveal — nothing for the LP to do
        return;
      case 'secretRevealed':
        return this.finalizeAndSweep(id, pda, req, meta);
      case 'completed':
        return this.recoverCompleted(id, pda, req, meta);
      default:
        return;
    }
  }

  async refreshReq(pda) {
    return this.client.fetchRetry(() =>
      this.client.program.account.mintRequest.fetch(pda)
    );
  }

  async minterAllowed(req) {
    if (cfg.keyUnwhitelistedMints) return true;
    const initiator = req.initiator.toBase58();
    if (cfg.minterAllowlist.length) return cfg.minterAllowlist.includes(initiator);
    const vaultState = await this.client.fetchRetry(() =>
      this.client.program.account.vault.fetch(this.vault)
    );
    const count = Number(vaultState.whitelistedMinterCount?.toString?.() ?? vaultState.whitelistedMinterCount ?? 0);
    return (vaultState.whitelistedMinters || [])
      .slice(0, count)
      .some((k) => k.toBase58() === initiator);
  }

  async mintCoverageGuard(req) {
    // Mirror the LP engagement policy, not the chain gate: measure the vault as
    // if this mint succeeds, at declared par terms, with the deployed co-LP leg
    // stressed by another configured XMR/collateral fall. Deployed backing is a
    // collateral-leg value proportional to sqrt(price), so a fall of stressBps
    // multiplies that leg by sqrt(1 - stressBps/10000).
    const [vault, pool, global] = await Promise.all([
      this.client.fetchRetry(() => this.client.program.account.vault.fetch(this.vault)),
      this.client.fetchRetry(() => this.client.program.account.marketPool.fetch(this.client.marketPool)),
      this.client.fetchRetry(() => this.client.program.account.globalState.fetch(this.client.globalState)),
    ]);
    const now = Math.floor(Date.now() / 1000);
    const debtIndex = BigInt(global.globalDebtIndex.toString());
    const actualDebt = BigInt(vault.normalizedDebt.toString()) * debtIndex / 10n ** 18n;
    const debtAfter = actualDebt + BigInt(vault.pendingDebt.toString()) + BigInt(req.wsxmrAmount.toString());
    const declared = BigInt(vault.thresholdLamportsPerWsxmr.toString());
    const free = BigInt(vault.collateralAmount.toString()) - BigInt(vault.lockedCollateral.toString());
    const deployed = deployedBackingTwap(pool, vault, now);
    const stress = BigInt(cfg.lpCoLpStressBps);
    const scale = 1_000_000n;
    const remainingBps = 10_000n - (stress < 10_000n ? stress : 10_000n);
    const multiplier = bigintSqrt(remainingBps * scale * scale / 10_000n);
    const stressedDeployed = deployed * multiplier / scale;
    const backing = free + stressedDeployed;
    const requiredAtDeclared = debtAfter * declared / 100_000_000n;
    const requiredWithBuffer = requiredAtDeclared * BigInt(cfg.lpMinCoverageBps) / 10_000n;
    return {
      ok: backing >= requiredWithBuffer,
      backing,
      requiredWithBuffer,
      debtAfter,
      deployed,
      stressedDeployed,
    };
  }

  // ── Stage 1: provide_lp_key ────────────────────────────────────────────
  async provideKeys(id, pda, req, meta) {
    const lp = this.client.payer;

    if (!(await this.minterAllowed(req).catch(() => false))) {
      meta.autoProcessError = 'minter-not-whitelisted';
      this.log(`[mint ${id.slice(0, 8)}] REFUSED: initiator is not in the LP beta minter whitelist`);
      return;
    }

    // Binding check: on Solana, claim_commitment = keccak256(user_public_key)
    // (commitment = keccak(compress(secret·G)) and user_public_key IS the
    // compressed point). Refuse to key an unspendable deposit.
    const bound = Buffer.from(keccak_256(Buffer.from(req.userPublicKey)))
      .equals(Buffer.from(req.claimCommitment));
    if (!bound) {
      meta.autoProcessError = 'commitment-pubkey mismatch';
      this.log(`[mint ${id.slice(0, 8)}] REFUSED: claim_commitment != keccak(user_public_key)`);
      return;
    }

    if (!moneroCrypto.isCanonicalPrimeOrderPoint(Buffer.from(req.userPublicKey))) {
      meta.autoProcessError = 'invalid user public key';
      this.log(`[mint ${id.slice(0, 8)}] REFUSED: user_public_key is not a canonical prime-order Ed25519 point`);
      return;
    }

    const coverage = await this.mintCoverageGuard(req).catch((e) => ({ ok: false, error: e.message }));
    if (!coverage.ok) {
      meta.autoProcessError = 'coverage-guard';
      this.log(`[mint ${id.slice(0, 8)}] REFUSED: stressed post-mint coverage below policy (${coverage.backing ?? '?'} < ${coverage.requiredWithBuffer ?? '?'})`);
      await this.alerter.alert(
        `mint-coverage-refused:${id}`,
        `WARNING: mint ${id} refused by LP coverage guard; vault needs collateral before more mints can be engaged`,
        { mint: id, backing: coverage.backing?.toString(), required: coverage.requiredWithBuffer?.toString(), error: coverage.error }
      );
      return;
    }

    // Recover or generate the LP secret — persisted BEFORE broadcast.
    let entry = this.store.get(id);
    let lpSecret;
    if (entry?.lpSecret) {
      lpSecret = Buffer.from(entry.lpSecret.replace(/^0x/, ''), 'hex');
      this.log(`[mint ${id.slice(0, 8)}] recovered persisted lpSecret`);
    } else {
      const seed = loadLpSecretSeed();
      let commitment;
      let pubKey;
      if (seed) {
        lpSecret = deriveMintLpSecret({ seed, programId: this.client.programId, requestPda: pda });
        commitment = secrets.computeCommitment(lpSecret);
        pubKey = secrets.computePublicKey(lpSecret);
      } else {
        const s = secrets.makeSecret();
        lpSecret = s.secret;
        commitment = s.commitment;
        pubKey = s.pubKey;
      }
      this.store.set(id, {
        lpSecret: '0x' + lpSecret.toString('hex'),
        lpCommitment: '0x' + commitment.toString('hex'),
        lpPublicKey: '0x' + pubKey.toString('hex'),
        secretDerivation: seed ? SECRET_DERIVATION : 'random-legacy',
        depositWalletPassword: crypto.randomBytes(24).toString('base64url'),
        createdAt: Date.now(),
        xmrAmount: req.xmrAmount.toString(),
      });
      entry = this.store.get(id);
      this.log(`[mint ${id.slice(0, 8)}] ${seed ? 'derived' : 'generated'} + persisted new lpSecret`);
    }

    // Persist the deposit scan restore height BEFORE broadcasting provide_lp_key.
    // Recomputing it after a restart can skip a deposit that mined while the LP
    // was offline; the persisted value is the crash-recovery cursor.
    entry = this.store.get(id);
    if (entry?.depositRestoreHeight == null) {
      const daemonHeight = await moneroWallet.getDaemonHeight().catch(() => 0);
      const restoreHeight = daemonHeight > 0
        ? Math.max(0, daemonHeight - cfg.depositRestoreBlocks)
        : 0;
      this.store.set(id, { depositRestoreHeight: restoreHeight });
      if (!daemonHeight) {
        this.log(`[mint ${id.slice(0, 8)}] WARNING: daemon height unavailable; deposit restore height persisted as 0`);
      }
    }

    const lpPub = secrets.computePublicKey(lpSecret);
    const lpCommitment = secrets.computeCommitment(lpSecret);

    // If keys are already on-chain (restart between broadcast and confirm),
    // verify they match our persisted secret before proceeding.
    const chainSpend = Buffer.from(req.lpPublicSpendKey);
    if (!chainSpend.equals(Buffer.alloc(32)) && !chainSpend.equals(lpPub)) {
      meta.autoProcessError = 'on-chain lp spend key != persisted secret';
      this.log(`[mint ${id.slice(0, 8)}] FATAL: on-chain LP keys don't match persisted secret — manual intervention`);
      return;
    }

    if (chainSpend.equals(Buffer.alloc(32))) {
      await this.client.rpcIx(
        this.client.program.methods
          .provideLpKey(Array.from(lpPub), Array.from(lpPub), Array.from(lpCommitment))
          .accounts({
            lp: lp.publicKey,
            vault: this.vault,
            globalState: this.client.globalState,
            marketPool: this.client.marketPool,
            mintRequest: pda,
          }),
        []
      );
      this.log(`[mint ${id.slice(0, 8)}] provide_lp_key confirmed`);
    } else {
      this.log(`[mint ${id.slice(0, 8)}] keys already on-chain, skipping provide_lp_key`);
    }

    // Deposit address: user spends + LP spends combined; viewable via lpSecret
    // (new scheme — lpPublicViewKey = lpPublicSpendKey).
    meta.depositAddress = await moneroCrypto.computeDepositAddress(
      hex(req.userPublicKey), hex(lpPub), hex(lpPub)
    );
    this.store.set(id, { depositAddress: meta.depositAddress });
    this.log(`[mint ${id.slice(0, 8)}] deposit address: ${meta.depositAddress}`);

    return this.awaitDepositAndReady(id, pda, await this.refreshReq(pda), meta);
  }

  // ── Stage 2: deposit scan → set_mint_ready ─────────────────────────────
  async awaitDepositAndReady(id, pda, req, meta) {
    let entry = this.store.get(id);
    if (!entry?.lpSecret) {
      this.log(`[mint ${id.slice(0, 8)}] no persisted lpSecret — cannot verify deposit`);
      return;
    }
    if (!entry.depositWalletPassword) {
      // Legacy ledger entries predate per-wallet random passwords. Generate and
      // persist one now; never reuse the historical shared static password.
      this.store.set(id, { depositWalletPassword: crypto.randomBytes(24).toString('base64url') });
      entry = this.store.get(id);
    }
    let depositAddress = meta.depositAddress || entry.depositAddress;
    if (!depositAddress) {
      const lpPub = secrets.computePublicKey(
        Buffer.from(entry.lpSecret.replace(/^0x/, ''), 'hex')
      );
      depositAddress = await moneroCrypto.computeDepositAddress(
        hex(req.userPublicKey), hex(lpPub), hex(lpPub)
      );
      meta.depositAddress = depositAddress;
    }

    if (!moneroWallet.isWalletConfigured?.() && !process.env.MONERO_WALLET_RPC_URL) {
      if (process.env.SKIP_DEPOSIT_VERIFICATION === '1') {
        this.log(`[mint ${id.slice(0, 8)}] SKIP_DEPOSIT_VERIFICATION=1 — marking ready without XMR scan`);
      } else {
        this.log(`[mint ${id.slice(0, 8)}] no Monero wallet configured — cannot verify deposit, waiting`);
        return;
      }
    } else {
      const expected = BigInt(req.xmrAmount.toString());
      this.log(`[mint ${id.slice(0, 8)}] scanning for ${expected} XMR atomic → ${depositAddress}`);
      try {
        let restoreHeight = entry.depositRestoreHeight;
        if (restoreHeight == null) {
          const height = await moneroWallet.getDaemonHeight().catch(() => 0);
          restoreHeight = Math.max(0, height - cfg.depositRestoreBlocks);
          this.store.set(id, {
            depositRestoreHeight: restoreHeight,
            depositRestoreHeightRecomputed: true,
          });
          await this.alerter.alert(
            `mint-restore-height-recomputed:${id}`,
            `WARNING: mint ${id} deposit restore height was missing and had to be recomputed; check for deposits made while the LP was offline`,
            { mint: id, restoreHeight }
          );
        }
        const depositTx = await moneroWallet.pollForDeposit(expected, {
          depositAddress,
          viewKeyHex: entry.lpSecret.replace(/^0x/, ''),
          restoreHeight,
          toleranceBps: cfg.depositToleranceBps,
          minConfirmations: cfg.depositMinConfirmations,
          intervalMs: cfg.depositPollIntervalMs,
          daemonScanIntervalMs: cfg.daemonScanIntervalMs,
          maxWaitMs: cfg.depositMaxWaitMs,
          walletPass: entry.depositWalletPassword,
          shouldAbort: async () => {
            const r = await this.refreshReq(pda).catch(() => null);
            if (!r) return false;
            const s = accounts.statusName(r.status);
            return DONE.has(s);
          },
        });
        meta.depositTx = depositTx;
        this.store.set(id, { depositTxHash: depositTx.txid, depositHeight: depositTx.height });
        this.log(`[mint ${id.slice(0, 8)}] deposit verified: ${depositTx.txid}`);
      } catch (e) {
        const r = await this.refreshReq(pda).catch(() => null);
        if (r && DONE.has(accounts.statusName(r.status))) {
          this.log(`[mint ${id.slice(0, 8)}] request resolved while scanning — stopping`);
          return;
        }
        meta.autoProcessError = e.message;
        this.log(`[mint ${id.slice(0, 8)}] deposit scan failed: ${e.message} — will retry next tick`);
        return;
      }
    }

    // Deposit verified → set_mint_ready
    const cur = await this.refreshReq(pda);
    if (accounts.statusName(cur.status) !== 'keyProvided') {
      this.log(`[mint ${id.slice(0, 8)}] status moved to ${accounts.statusName(cur.status)} before set_mint_ready — skipping`);
      return;
    }
    await this.client.rpcIx(
      this.client.program.methods.setMintReady().accounts({
        lp: this.client.payer.publicKey,
        vault: this.vault,
        globalState: this.client.globalState,
        marketPool: this.client.marketPool,
        mintRequest: pda,
      }),
      []
    );
    this.log(`[mint ${id.slice(0, 8)}] set_mint_ready confirmed — waiting for user reveal`);
  }

  // ── Stage 3: finalize_mint + sweep the Monero deposit ──────────────────
  async finalizeAndSweep(id, pda, req, meta) {
    const lp = this.client.payer;

    const recipientWsxmrAta = getAssociatedTokenAddressSync(
      this.client.wsxmrMint, req.recipient, true, TOKEN_2022_PROGRAM_ID
    );
    const lpWsxmrAta = getAssociatedTokenAddressSync(
      this.client.wsxmrMint, lp.publicKey, true, TOKEN_2022_PROGRAM_ID
    );
    // finalize_mint requires both ATAs to already exist on-chain. The LP's is
    // created here; the recipient's is normally created by the frontend at
    // initiate_mint, but first-time minters may not have one — create it too.
    for (const [ata, owner, tag] of [
      [lpWsxmrAta, lp.publicKey, 'LP wsXMR ATA'],
      [recipientWsxmrAta, req.recipient, 'recipient wsXMR ATA'],
    ]) {
      if (!(await this.client.conn.getAccountInfo(ata))) {
        const tx = new Transaction().add(
          createAssociatedTokenAccountInstruction(
            lp.publicKey, ata, owner,
            this.client.wsxmrMint, TOKEN_2022_PROGRAM_ID
          )
        );
        await sendAndConfirm(this.client.conn, tx, [lp]);
        this.log(`[mint ${id.slice(0, 8)}] created ${tag}`);
      }
    }

    let cur = await this.refreshReq(pda);
    if (accounts.statusName(cur.status) === 'secretRevealed') {
      await this.client.rpcIx(
        this.client.program.methods.finalizeMint()
          .preInstructions([CU(400_000)])
          .accounts({
            caller: lp.publicKey,
            vaultLp: lp.publicKey,
            vault: this.vault,
            globalState: this.client.globalState,
            marketPool: this.client.marketPool,
            mintRequest: pda,
            wsxmrMint: this.client.wsxmrMint,
            recipientWsxmrAta,
            lpWsxmrAta,
            pendingReturns: this.client.pendingReturns(req.initiator),
            ...this.client.collateralAccounts(this.vault),
            tokenProgram: TOKEN_2022_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
          }),
        []
      );
      this.log(`[mint ${id.slice(0, 8)}] finalize_mint confirmed`);
      cur = await this.refreshReq(pda);
    }

    await this.sweepIfNeeded(id, pda, cur, meta);
    meta.finalStatus = accounts.statusName(cur.status);
  }

  // ── Terminal recovery: completed mint ≠ swept XMR ─────────────────────────
  // This path is required even if the frontend uses separate reveal/finalize
  // transactions: the LP may miss the short-lived secretRevealed state, and a
  // restart must be able to reconstruct everything from chain + persistent
  // secrets. It is the Solana equivalent of EVM startupSweepFinalizedMints.
  async recoverCompleted(id, pda, req, meta) {
    let entry = this.store.get(id);
    if (!entry?.completedAt) {
      this.store.set(id, { completedAt: Date.now() });
      entry = this.store.get(id);
    }
    if (entry?.swept || entry?.sweepStatus === 'swept' || entry?.fixtureAcknowledged) {
      meta.finalStatus = 'completed';
      return;
    }
    const unsweptMs = Date.now() - Number(entry.completedAt || Date.now());
    if (unsweptMs > 2 * 60 * 60 * 1000) {
      await this.alerter.alert(
        `mint-unswept:${id}`,
        `CRITICAL: completed mint ${id} has remained unswept for ${Math.round(unsweptMs / 60000)} minutes; lp_secret + revealed user secret are a full spend key until swept`,
        { mint: id, unsweptMs }
      );
    }
    await this.sweepIfNeeded(id, pda, req, meta, { terminal: true });
    meta.finalStatus = 'completed';
  }

  async sweepIfNeeded(id, pda, req, meta, { terminal = false } = {}) {
    const entry = this.store.get(id);
    if (entry?.swept || entry?.sweepStatus === 'swept' || entry?.fixtureAcknowledged) return;

    const now = Date.now();
    if (terminal && entry?.sweepNextAttemptAt && entry.sweepNextAttemptAt > now) return;

    if (!entry?.lpSecret || !cfg.lpMoneroAddress) {
      const reason = !entry?.lpSecret ? 'no persisted lpSecret' : 'LP_MONERO_ADDRESS unset';
      if (!entry?.sweepManualLogged) {
        this.log(`[mint ${id.slice(0, 8)}] completed — sweep requires manual recovery (${reason})`);
        this.store.set(id, {
          sweepStatus: 'manual-required',
          sweepError: reason,
          sweepManualLogged: true,
        });
      }
      meta.autoProcessError = 'sweep-manual-required: ' + reason;
      return;
    }

    let latest = req;
    let revealed = Buffer.from(latest.revealedSecret || []);
    if (revealed.length !== 32 || revealed.equals(Buffer.alloc(32))) {
      latest = await this.refreshReq(pda);
      revealed = Buffer.from(latest.revealedSecret || []);
    }
    if (revealed.length !== 32 || revealed.equals(Buffer.alloc(32))) {
      // A completed mint should always carry the user secret in storage. Keep
      // this as an explicit abnormal state rather than silently dropping it.
      this.store.set(id, {
        sweepStatus: 'missing-user-secret',
        sweepError: 'completed mint has no revealed_secret in account storage',
      });
      this.log(`[mint ${id.slice(0, 8)}] completed but revealed_secret is missing — manual inspection required`);
      return;
    }

    const attempts = Number(entry?.sweepAttempts || 0);
    this.store.set(id, {
      sweepStatus: 'attempting',
      sweepLastAttemptAt: now,
      sweepAttempts: attempts + 1,
      sweepError: null,
    });

    try {
      const res = await moneroWallet.sweepMintDeposit({
        userSecretHex: leToBeHex(revealed),
        lpSecretHex: entry.lpSecret.replace(/^0x/, ''),
        lpMainAddress: cfg.lpMoneroAddress,
        restoreHeight: Math.max(0, (entry.depositHeight || 0) - 5),
        depositHeight: entry.depositHeight || 0,
        viewKeyLeHex: entry.lpSecret.replace(/^0x/, ''),
      });
      if (res.swept) {
        this.store.set(id, {
          swept: true,
          sweepStatus: 'swept',
          sweepTxs: res.txHashes,
          sweptAt: Date.now(),
          sweepAmount: res.amount?.toString?.() ?? String(res.amount ?? ''),
          sweepError: null,
          sweepNextAttemptAt: null,
        });
        this.log(`[mint ${id.slice(0, 8)}] sweep complete: ${res.amount} atomic, txs=${res.txHashes.length}`);
        if (entry.depositAddress && entry.lpSecret) {
          const deleted = await moneroWallet.deleteDepositScanWallet(
            entry.depositAddress,
            entry.lpSecret.replace(/^0x/, ''),
          ).catch(() => false);
          if (deleted) this.log(`[mint ${id.slice(0, 8)}] deleted disposable deposit-scan wallet`);
        }
      } else {
        const backoff = Math.min(cfg.sweepRetryMaxMs, cfg.sweepRetryBaseMs * (2 ** Math.min(attempts, 8)));
        this.store.set(id, {
          swept: false,
          sweepStatus: 'retrying',
          sweepTxs: res.txHashes || [],
          sweepLastBalance: res.balance?.toString?.() ?? String(res.balance ?? ''),
          sweepNextAttemptAt: Date.now() + backoff,
          sweepError: 'no unlocked deposit output found yet',
        });
        this.log(`[mint ${id.slice(0, 8)}] sweep not ready/found — retry in ${Math.round(backoff / 1000)}s`);
      }
    } catch (e) {
      const backoff = Math.min(cfg.sweepRetryMaxMs, cfg.sweepRetryBaseMs * (2 ** Math.min(attempts, 8)));
      this.store.set(id, {
        swept: false,
        sweepStatus: 'failed',
        sweepError: e.message ?? String(e),
        sweepNextAttemptAt: Date.now() + backoff,
      });
      meta.autoProcessError = 'sweep: ' + (e.message ?? e);
      this.log(`[mint ${id.slice(0, 8)}] sweep failed: ${e.message ?? e} — retry in ${Math.round(backoff / 1000)}s`);
    }
  }
}
