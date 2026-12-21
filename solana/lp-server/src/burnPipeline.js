// burnPipeline.js — LP burn state machine for the Solana program.
//
// Mirrors lp-server-js/burnHandler.js, adapted for account scanning:
//   requested → propose_hash(commitment, lp_spend, lp_view) → send XMR to the
//               shared burn address (user_spend + lp_spend, viewable by user)
//   committed → finalize_burn(lp_secret) — reveals LP secret on-chain so the
//               user can sweep the shared XMR (their payout)
//   slashed / resolved-with-user-secret → LP sweeps the shared XMR BACK to its
//               main wallet (it now knows both secrets)
//
// Crash-safety: the burn secret is persisted BEFORE propose_hash. If the LP
// crashes after sending XMR, the persisted secret is the only path to recover.

import { PublicKey, SystemProgram, ComputeBudgetProgram } from '@solana/web3.js';
import { TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { secrets, accounts } from '../../client/client.js';
import * as moneroCrypto from '../moneroCrypto.js';
import * as moneroWallet from '../moneroWallet.js';
import { cfg } from './config.js';
import { Alerter } from './alerts.js';
import { recoverSecretFromTxHistory, anchorDiscriminator } from './secretRecovery.js';
import {
  deriveBurnLpSecret,
  loadLpSecretSeed,
  SECRET_DERIVATION,
} from './deterministicSecrets.js';

const ACTIVE = new Set(['requested', 'proposed', 'committed']);
const TERMINAL = new Set(['completed', 'slashed', 'cancelled']);
const CU = (u) => ComputeBudgetProgram.setComputeUnitLimit({ units: u });
/** BURN_CHOICE_WINDOW in the program: how long the requester alone picks the exit. */
export const BURN_CHOICE_WINDOW_SECONDS = Number(process.env.BURN_CHOICE_WINDOW_SECONDS || 86_400);
/** 20 confirmations is about 40 minutes; a later payout cannot be confirmed in time. */
const MIN_PAYOUT_LEAD_SECONDS = Number(process.env.BURN_MIN_PAYOUT_LEAD_SECONDS || 2700);

const hex = (arr) => Buffer.from(arr).toString('hex');
/** LE scalar bytes → big-endian hex for sweepMintDeposit's BigInt() path. */
const leToBeHex = (bytes) => '0x' + Buffer.from(bytes).reverse().toString('hex');
const ZERO32 = Buffer.alloc(32);

export class BurnPipeline {
  constructor({ client, vault, store, log = console.log }) {
    this.client = client;
    this.vault = vault;
    this.store = store;
    this.log = log;
    this.inFlight = new Map();
    this.tracked = new Map();
    this.payoutReservations = new Map();
    this.proposalBudgetQueue = Promise.resolve();
    this.tickCount = 0;
    this.alerter = new Alerter({
      log,
      webhookUrl: cfg.alertWebhookUrl,
      repeatMs: cfg.alertRepeatMs,
    });
  }

  async tick() {
    this.tickCount += 1;
    // Approximately once per day at the default 15s poll cadence. This catches
    // the two payout failures that matter operationally: duplicate outgoing txs
    // for one burn and a completed/committed burn with no matching payment.
    if (this.tickCount % Number(process.env.PAYOUT_RECONCILE_TICKS || 5760) === 1) {
      await this.reconcilePayouts().catch((e) =>
        this.log(`[burn reconcile] failed: ${e.message ?? e}`));
    }
    const reqs = await this.client.fetchRetry(() =>
      this.client.scanBurnRequests(this.vault,
        new Set([...ACTIVE, 'slashed', 'cancelled']))
    );
    // Observe the whole scan before any async process starts. Payout budgeting
    // must see all in-flight burns, not just the requests whose async state
    // machine happened to start first. Every lockable burn is proposed: the
    // on-chain MAX_BURN_REQUESTS_PER_VAULT bound is the admission limit, and
    // deliberately expiring excess requests would pay par instead of XMR.
    const liveIds = new Set();
    for (const { pubkey, request } of reqs) {
      liveIds.add(pubkey.toBase58());
      if (cfg.burnRequestIgnore.has(pubkey.toBase58())) continue;
      this.observeRequest(pubkey, request);
    }
    // Critical-2 (Fourfold audit): request ids are client-chosen and unbound —
    // two users can share one at different PDAs. Detect and loudly alert any
    // live collision; keying below is by full request PDA, so secrets can
    // never be reused across the colliding requests, but the collision itself
    // is an attack signal worth paging on.
    {
      const byReqId = new Map();
      for (const { pubkey, request } of reqs) {
        const rid = hex(request.requestId);
        if (byReqId.has(rid) && byReqId.get(rid) !== pubkey.toBase58()) {
          this.log(`[burn SECURITY] request-id collision across live PDAs ${byReqId.get(rid)} / ${pubkey.toBase58()} (id ${rid.slice(0, 12)}…) — serving strictly by PDA`);
        }
        byReqId.set(rid, pubkey.toBase58());
      }
    }
    for (const { pubkey, request } of reqs) {
      if (!cfg.burnRequestIgnore.has(pubkey.toBase58())) this.maybeProcess(pubkey, request);
    }
    await this.reconcileVanished(liveIds);
    for (const id of this.tracked.keys()) {
      const e = this.tracked.get(id);
      if (e.finalStatus && TERMINAL.has(e.finalStatus)) this.tracked.delete(id);
    }
  }

  async reconcileVanished(liveIds) {
    const now = Date.now();
    for (const [id, entry] of Object.entries(this.store.data || {})) {
      if (liveIds.has(id) || this.inFlight.has(id)) continue;
      if (!entry?.lpSecret || !entry?.pda || !entry?.moneroTxHash) continue;
      if (entry.sweptBack || entry.vanishedCompleted || entry.status === 'completed') continue;
      if (entry.vanishedNextCheckAt && entry.vanishedNextCheckAt > now) continue;

      const pda = new PublicKey(entry.pda);
      let userSecretBuf = entry.recoveredUserSecretHex ? Buffer.from(entry.recoveredUserSecretHex, 'hex') : null;
      if (!userSecretBuf) {
        const info = await this.client.fetchRetry(() => this.client.conn.getAccountInfo(pda)).catch(() => undefined);
        if (info === undefined || info !== null) continue;

        const found = await recoverSecretFromTxHistory({
          connection: this.client.conn,
          programId: this.client.programId,
          pda,
          instructionNames: ['claim_slashed_collateral', 'resolve_declined_proposal', 'settle_declined_at_market'],
        }).catch((e) => {
          this.log(`[burn ${id.slice(0, 8)}] tx-history user_secret recovery failed: ${e.message ?? e}`);
          return undefined;
        });
        if (found === undefined) continue;
        if (found?.secret) {
          userSecretBuf = found.secret;
          this.store.set(id, {
            recoveredUserSecretHex: Buffer.from(found.secret).toString('hex'),
            recoveredUserSecretTx: found.signature,
          });
          this.log(`[burn ${id.slice(0, 8)}] recovered user_secret for closed PDA from tx ${found.signature}`);
          await this.alerter.alert(
            `burn-vanished-recovered:${id}`,
            `CRITICAL: BurnRequest PDA ${entry.pda} closed before sweep-back; recovered user_secret from tx ${found.signature} and retrying sweep-back`,
          );
        } else {
          // Check whether settle_burn succeeded normally (user received XMR).
          const settled = await this._hasConfirmedIx(pda, 'settle_burn').catch(() => null);
          if (settled === true) {
            this.store.set(id, { status: 'completed', vanishedCompleted: true });
          } else if (settled === false) {
            await this.alerter.alert(
              `burn-vanished-unrecovered:${id}`,
              `CRITICAL: BurnRequest PDA ${entry.pda} with relayed XMR tx ${entry.moneroTxHash} vanished without settle_burn or recoverable user_secret — manual inspection required`,
            );
            this.store.set(id, { vanishedNextCheckAt: now + cfg.sweepRetryMaxMs });
          }
          continue;
        }
      }

      const meta = this.tracked.get(id) || { pda: entry.pda, status: 'slashed' };
      await this.sweepBack(id, { userSecret: userSecretBuf, status: { slashed: {} } }, meta);
    }
  }

  async _hasConfirmedIx(pda, ixName) {
    const disc = anchorDiscriminator(ixName);
    const progStr = this.client.programId.toBase58();
    const sigs = await this.client.conn.getSignaturesForAddress(pda, { limit: 25 }, 'confirmed');
    for (const info of sigs) {
      if (info.err) continue;
      const tx = await this.client.conn.getTransaction(info.signature, {
        maxSupportedTransactionVersion: 0,
        commitment: 'confirmed',
      });
      if (!tx || tx.meta?.err) continue;
      const msg = tx.transaction?.message;
      if (!msg) continue;
      const keys = [];
      if (typeof msg.getAccountKeys === 'function') {
        const resolved = msg.getAccountKeys({ accountKeysFromLookups: tx.meta?.loadedAddresses });
        for (let i = 0; i < resolved.length; i++) keys.push(resolved.get(i)?.toBase58?.() ?? '');
      } else {
        for (const k of msg.staticAccountKeys || msg.accountKeys || []) keys.push(typeof k === 'string' ? k : k.toBase58());
      }
      for (const ix of msg.compiledInstructions || msg.instructions || []) {
        if (keys[ix.programIdIndex] !== progStr) continue;
        const data = typeof ix.data === 'string'
          ? Buffer.from((await import('@coral-xyz/anchor')).default.utils.bytes.bs58.decode(ix.data))
          : Buffer.from(ix.data || []);
        if (data.length >= 8 && data.subarray(0, 8).equals(disc)) return true;
      }
    }
    return false;
  }

  observeRequest(pda, req) {
    // Secrets/tracking are keyed by the full request PDA, never by the
    // client-chosen request id — request ids are unbound 32 bytes and can
    // collide across users (Fourfold Critical-2). The PDA is seed-bound to
    // the user and can never be reinitialized (permanent-account remediation),
    // so it is the unique-per-instantiation identity.
    const id = pda.toBase58();
    const status = accounts.statusName(req.status);
    const meta = this.tracked.get(id) || {};
    meta.status = status;
    meta.wsxmrAmount = req.wsxmrAmount.toString();
    meta.xmrAmount = req.xmrAmount.toString();
    meta.user = req.user.toBase58();
    meta.deadline = Number(req.deadline.toString());
    meta.pda = pda.toBase58();
    meta.lastSeenAt = Date.now();
    this.tracked.set(id, meta);
    return { id, status, meta };
  }

  payoutObligations() {
    const byId = new Map();
    for (const [id, meta] of this.tracked.entries()) {
      if (meta.status !== 'proposed' && meta.status !== 'committed') continue;
      const entry = this.store.get(id);
      if (entry?.payoutState === 'relayed' && entry?.moneroTxHash) continue;
      byId.set(id, BigInt(meta.xmrAmount || 0));
    }
    for (const [id, amount] of this.payoutReservations.entries()) byId.set(id, amount);
    let total = 0n;
    for (const amount of byId.values()) total += amount;
    return { total, count: byId.size };
  }

  /** Serialize budget checks so concurrent scans cannot all pass using the
   * same unlocked balance. This is a pre-proposal admission control only; the
   * final transfer construction still performs wallet-rpc's authoritative
   * unlocked-balance check. */
  async assertPayoutBudget(id) {
    if (!moneroWallet.isWalletConfigured() || process.env.SKIP_BURN_XMR_SEND === '1') return;
    const run = this.proposalBudgetQueue.then(async () => {
      const { unlockedBalance } = await moneroWallet.getBalance();
      const { total, count } = this.payoutObligations();
      const required = total + cfg.burnPayoutFeeBufferAtomic * BigInt(count);
      if (unlockedBalance < required) {
        throw new Error(
          `insufficient unlocked XMR for burn obligations: have ${unlockedBalance}, need ${required} ` +
          `across ${count} in-flight payout(s); refusing new propose_hash`
        );
      }
    });
    this.proposalBudgetQueue = run.catch(() => {});
    return run;
  }

  releasePayoutReservation(id) {
    this.payoutReservations.delete(id);
  }

  maybeProcess(pda, req) {
    const id = pda.toBase58();
    if (this.inFlight.has(id)) return;
    const p = this.process(id, pda, req)
      .catch((e) => this.log(`[burn ${id.slice(0, 8)}] error: ${e.message ?? e}`))
      .finally(() => this.inFlight.delete(id));
    this.inFlight.set(id, p);
  }

  async process(id, pda, req) {
    const { status, meta } = this.observeRequest(pda, req);

    // Fourfold belt-and-braces: refuse to engage a request whose ledger entry
    // is terminal while the live phase is not (see mintPipeline note).
    {
      const existing = this.store.get(id);
      if (existing && TERMINAL.has(existing.status) && !TERMINAL.has(status)) {
        this.log(`[burn ${id.slice(0, 8)}] SECURITY REFUSAL: terminal ledger entry (${existing.status}) but live status ${status} — refusing to serve`);
        return;
      }
    }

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
      case 'requested':
        return this.propose(id, pda, req, meta);
      case 'proposed':
        return this.proposed(id, pda, req, meta);
      case 'committed':
        return this.finalize(id, pda, req, meta);
      case 'slashed':
      case 'cancelled':
        return this.sweepBack(id, req, meta);
      default:
        return;
    }
  }

  async refreshReq(pda) {
    return this.client.fetchRetry(() =>
      this.client.program.account.burnRequest.fetch(pda)
    );
  }

  // ── Stage 1: propose_hash → send XMR to shared address ──────────────────
  async propose(id, pda, req, meta) {
    const lp = this.client.payer;

    let entry = this.store.get(id);
    let secret;
    if (entry?.lpSecret) {
      secret = Buffer.from(entry.lpSecret.replace(/^0x/, ''), 'hex');
      this.log(`[burn ${id.slice(0, 8)}] recovered persisted lpSecret`);
    } else {
      const seed = loadLpSecretSeed();
      let commitment;
      let pubKey;
      if (seed) {
        secret = deriveBurnLpSecret({ seed, programId: this.client.programId, requestPda: pda });
        commitment = secrets.computeCommitment(secret);
        pubKey = secrets.computePublicKey(secret);
      } else {
        const s = secrets.makeSecret();
        secret = s.secret;
        commitment = s.commitment;
        pubKey = s.pubKey;
      }
      this.store.set(id, {
        lpSecret: '0x' + secret.toString('hex'),
        lpCommitment: '0x' + commitment.toString('hex'),
        lpPublicKey: '0x' + pubKey.toString('hex'),
        secretDerivation: seed ? SECRET_DERIVATION : 'random-legacy',
        createdAt: Date.now(),
        xmrAmount: req.xmrAmount.toString(),
      });
      entry = this.store.get(id);
      this.log(`[burn ${id.slice(0, 8)}] ${seed ? 'derived' : 'generated'} + persisted burn secret`);
    }

    const lpPub = secrets.computePublicKey(secret);
    const commitment = secrets.computeCommitment(secret);

    // Solana burn payouts are recoverable only when the user's view key is the
    // same key as their spend key: the later user_secret reveal is then also the
    // private view key. The program enforces this for new requests; refuse to
    // pay any legacy/non-conforming request rather than stranding LP XMR.
    if (!moneroCrypto.isCanonicalPrimeOrderPoint(Buffer.from(req.userPublicKey))) {
      meta.autoProcessError = 'invalid user public key';
      this.log(`[burn ${id.slice(0, 8)}] FATAL: user_public_key is not a canonical prime-order Ed25519 point — refusing XMR payout`);
      // The program rejects such keys, so this is a pre-upgrade request or a
      // program regression. Left unproposed it settles at par after the deadline.
      await this.alerter.alert(
        `burn-invalid-key:${id}`,
        `CRITICAL: burn ${id} has an unpayable user key and will force-settle at par unless propose_hash is sent manually (never send it XMR)`,
        { burn: id, deadline: meta.deadline }
      );
      return;
    }

    if (!Buffer.from(req.userViewKey).equals(Buffer.from(req.userPublicKey))) {
      meta.autoProcessError = 'non-conforming burn view key';
      this.log(`[burn ${id.slice(0, 8)}] FATAL: user_view_key != user_public_key — refusing XMR payout`);
      return;
    }

    const chainSpend = Buffer.from(req.lpPublicSpendKey);
    if (!chainSpend.equals(ZERO32) && !chainSpend.equals(lpPub)) {
      meta.autoProcessError = 'on-chain lp spend key != persisted secret';
      this.log(`[burn ${id.slice(0, 8)}] FATAL: on-chain LP keys don't match persisted secret`);
      return;
    }

    // propose_hash on-chain FIRST — if the tx reverts, no XMR is sent to an
    // unproposed shared address. Before creating that interactive obligation,
    // reserve its payout against the currently unlocked wallet balance. The LP
    // float must operationally be sized for the program's 50-request bound;
    // refusing business for lack of XMR is a critical operator alert because
    // an expired request settles at par instead of at market.
    if (chainSpend.equals(ZERO32)) {
      const hadReservation = this.payoutReservations.has(id);
      this.payoutReservations.set(id, BigInt(req.xmrAmount.toString()));
      let proposalSubmitted = false;
      try {
        await this.assertPayoutBudget(id);
        await this.client.rpcIx(
          this.client.program.methods.proposeHash(
            Array.from(commitment), Array.from(lpPub)
          ).accounts({ lp: lp.publicKey, vault: this.vault, burnRequest: pda, globalState: this.client.globalState }),
          []
        );
        proposalSubmitted = true;
      } catch (e) {
        if (!hadReservation && !proposalSubmitted) this.payoutReservations.delete(id);
        throw e;
      }
      this.log(`[burn ${id.slice(0, 8)}] propose_hash confirmed`);
    } else {
      this.log(`[burn ${id.slice(0, 8)}] proposal already on-chain, skipping`);
    }

    // Shared burn address: user_spend + lp_spend, view key = user's.
    meta.sharedAddress = await moneroCrypto.computeBurnAddress(
      hex(req.userPublicKey), hex(req.userViewKey), hex(lpPub)
    );
    this.store.set(id, { sharedAddress: meta.sharedAddress });
    this.log(`[burn ${id.slice(0, 8)}] shared address: ${meta.sharedAddress}`);

    await this.ensurePayout(id, req, meta);
  }

  /**
   * Ensure the proposed burn's Monero payout exists. This must also run while
   * the request is already `proposed`: a daemon rejection or wallet restart can
   * happen after propose_hash but before the payout is relayed, and the payout
   * is not optional merely because the proposal landed.
   */
  async ensurePayout(id, req, meta) {
    let entry = this.store.get(id);
    if (entry?.payoutState === 'relayed' && entry.moneroTxHash) {
      this.releasePayoutReservation(id);
      meta.moneroTxHash = entry.moneroTxHash;
      return true;
    }
    // Legacy entries only persisted a hash after the old broadcast call returned.
    // Treat those as already relayed; entries without a hash are recovered by the
    // outgoing-payment scan below rather than blindly paying again.
    if (entry?.moneroTxHash && !entry.payoutState) {
      this.store.set(id, { payoutState: 'relayed' });
      this.releasePayoutReservation(id);
      meta.moneroTxHash = entry.moneroTxHash;
      return true;
    }
    if (!entry?.lpSecret) {
      meta.autoProcessError = 'xmr-send: missing persisted lpSecret';
      this.log(`[burn ${id.slice(0, 8)}] cannot send payout — missing persisted lpSecret`);
      return false;
    }

    if (!meta.sharedAddress) {
      const lpPub = entry.lpPublicKey
        ? entry.lpPublicKey.replace(/^0x/, '')
        : hex(secrets.computePublicKey(Buffer.from(entry.lpSecret.replace(/^0x/, ''), 'hex')));
      meta.sharedAddress = await moneroCrypto.computeBurnAddress(
        hex(req.userPublicKey), hex(req.userViewKey), lpPub
      );
    }
    if (entry.sharedAddress !== meta.sharedAddress) {
      this.store.set(id, { sharedAddress: meta.sharedAddress });
    }

    if (!moneroWallet.isWalletConfigured()) {
      if (process.env.SKIP_BURN_XMR_SEND === '1') {
        this.log(`[burn ${id.slice(0, 8)}] SKIP_BURN_XMR_SEND=1 — no XMR sent (devnet)`);
      } else {
        this.log(`[burn ${id.slice(0, 8)}] no Monero wallet — cannot send payout; user will not confirm`);
      }
      return false;
    }

    const amountAtomic = BigInt(req.xmrAmount.toString());
    entry = this.store.get(id);
    let payoutState = entry.payoutState || 'none';

    if (payoutState === 'built-invalid') {
      if (process.env.ALLOW_REBUILD !== id) {
        await this.alerter.alert(
          `burn-payout-invalid:${id}`,
          `CRITICAL: burn ${id} payout is built-invalid; manual review required (ALLOW_REBUILD=${id} to override)`,
          { burn: id, txHash: entry.moneroTxHash || null }
        );
        return false;
      }
      this.log(`[burn ${id.slice(0, 8)}] operator ALLOW_REBUILD override accepted — rebuilding payout`);
      this.store.set(id, {
        payoutState: 'none',
        moneroTxHash: undefined,
        moneroTxKey: undefined,
        moneroTxMetadata: undefined,
      });
      payoutState = 'none';
    }

    const scanHeight = Number(entry.payoutScanHeight || 0);
    const findProof = async (expectedTxid = null) => {
      const matches = await moneroWallet.findOutgoingTransfersTo(
        meta.sharedAddress,
        amountAtomic,
        Math.max(0, scanHeight - 5),
      ).catch(() => []);
      return matches.find((t) => !expectedTxid || t.txid === expectedTxid) || null;
    };

    try {
      if (payoutState === 'none' || payoutState === 'building') {
        // No broadcast can have happened while building because transfer uses
        // do_not_relay. Still scan first as belt-and-braces recovery for legacy
        // crashes between broadcast and hash persistence.
        const existing = await findProof(entry.moneroTxHash || null);
        if (existing) {
          this.store.set(id, {
            payoutState: 'relayed',
            moneroTxHash: existing.txid,
            moneroTxHeight: existing.height || undefined,
          });
          meta.moneroTxHash = existing.txid;
          this.releasePayoutReservation(id);
          this.log(`[burn ${id.slice(0, 8)}] adopted existing outgoing payout ${existing.txid}`);
          return true;
        }

        const height = scanHeight || await moneroWallet.getDaemonHeight().catch(() => 0);
        this.store.set(id, {
          payoutState: 'building',
          payoutScanHeight: height,
        });
        const built = await moneroWallet.buildPayout({
          destination: meta.sharedAddress,
          amountAtomic,
        });
        this.store.set(id, {
          payoutState: 'built',
          moneroTxHash: built.txHash,
          moneroTxKey: built.txKey,
          moneroTxMetadata: built.txMetadata,
          moneroTxFee: built.fee,
        });
        payoutState = 'built';
        entry = this.store.get(id);
        this.log(`[burn ${id.slice(0, 8)}] payout built locally: ${built.txHash}`);
      }

      if (payoutState === 'built') {
        try {
          await moneroWallet.relayPayout(entry.moneroTxMetadata);
          this.store.set(id, { payoutState: 'relayed' });
          meta.moneroTxHash = entry.moneroTxHash;
          meta.autoProcessError = null;
          this.releasePayoutReservation(id);
          this.log(`[burn ${id.slice(0, 8)}] XMR payout relayed: ${entry.moneroTxHash}`);
          return true;
        } catch (relayErr) {
          // A timeout can mean the first relay actually succeeded. Re-relaying
          // the saved metadata is safe, but before declaring corruption look for
          // proof that this exact payment reached the daemon/wallet.
          const proof = await findProof(entry.moneroTxHash);
          if (proof) {
            this.store.set(id, {
              payoutState: 'relayed',
              moneroTxHeight: proof.height || undefined,
            });
            meta.moneroTxHash = entry.moneroTxHash;
            this.releasePayoutReservation(id);
            this.log(`[burn ${id.slice(0, 8)}] payout already visible after relay uncertainty: ${entry.moneroTxHash}`);
            return true;
          }
          const msg = relayErr.message || String(relayErr);
          if (/double spend|double_spend|tx spent/i.test(msg)) {
            this.store.set(id, {
              payoutState: 'built-invalid',
              payoutError: msg,
            });
            await this.alerter.alert(
              `burn-payout-invalid:${id}`,
              `CRITICAL: burn ${id} payout relay reports double spend and no payment proof was found; automatic rebuild disabled`,
              { burn: id, txHash: entry.moneroTxHash || null, error: msg }
            );
          } else {
            this.store.set(id, { payoutError: msg });
            this.log(`[burn ${id.slice(0, 8)}] payout relay failed: ${msg} — same transaction will be relayed next tick`);
          }
          return false;
        }
      }
    } catch (e) {
      meta.autoProcessError = 'xmr-send: ' + e.message;
      this.log(`[burn ${id.slice(0, 8)}] XMR payout state machine failed: ${e.message} — will retry next tick`);
      return false;
    }

    meta.autoProcessError = 'xmr-send: unexpected payout state ' + payoutState;
    this.log(`[burn ${id.slice(0, 8)}] unexpected payout state ${payoutState}`);
    return false;
  }

  /** Daily reconciliation: every completed/committed burn must correspond to
   * exactly one outgoing payment to its shared address. */
  async reconcilePayouts() {
    if (!moneroWallet.isWalletConfigured()) return;
    const reqs = await this.client.fetchRetry(() =>
      this.client.scanBurnRequests(this.vault, new Set(['committed', 'completed']))
    );
    for (const { pubkey, request: req } of reqs) {
      const id = pubkey.toBase58();
      const entry = this.store.get(id) || {};
      if (entry.fixtureAcknowledged) continue;
      let sharedAddress = entry.sharedAddress;
      if (!sharedAddress) {
        const lpSpend = hex(req.lpPublicSpendKey);
        if (/^0+$/.test(lpSpend)) continue;
        sharedAddress = await moneroCrypto.computeBurnAddress(
          hex(req.userPublicKey), hex(req.userViewKey), lpSpend
        );
      }
      const matches = await moneroWallet.findOutgoingTransfersTo(
        sharedAddress,
        BigInt(req.xmrAmount.toString()),
        Number(entry.payoutScanHeight || 0),
      ).catch(() => []);
      const txids = [...new Set(matches.map((t) => t.txid))];
      if (txids.length > 1) {
        await this.alerter.alert(
          `burn-payout-duplicate:${id}`,
          `CRITICAL: duplicate XMR payouts detected for burn ${id}: ${txids.join(',')}`,
          { burn: id, txids }
        );
      } else if (txids.length === 0) {
        await this.alerter.alert(
          `burn-payout-missing:${id}`,
          `CRITICAL: no outgoing XMR payout found for ${accounts.statusName(req.status)} burn ${id}`,
          { burn: id, sharedAddress }
        );
      }
    }
  }

  async proposed(id, pda, req, meta) {
    // Never start a payout the requester can no longer confirm: the XMR would sit in
    // the shared address until they reveal their key. An already relayed or built
    // payout still goes through ensurePayout so its bookkeeping completes.
    const state = this.store.get(id)?.payoutState;
    const started = state === 'relayed' || state === 'built';
    const secondsLeft = meta.deadline - Math.floor(Date.now() / 1000);
    if (started || secondsLeft >= MIN_PAYOUT_LEAD_SECONDS) {
      await this.ensurePayout(id, req, meta);
    } else if (secondsLeft > 0) {
      await this.alerter.alert(
        `burn-payout-too-late:${id}`,
        `CRITICAL: burn ${id} is unpaid with ${secondsLeft}s left to confirm; not paying, the user may settle in collateral at the AMM price`,
        { burn: id, secondsLeft }
      );
    }
    return this.checkProposedDeadline(id, pda, req, meta);
  }

  // ── Stage 1b: proposed waiting for user confirm — deadline check ─────────
  async checkProposedDeadline(id, pda, req, meta) {
    const now = Math.floor(Date.now() / 1000);
    // The requester picks wsXMR or AMM-priced collateral first; the program
    // rejects abandon_proposed_burn until that choice window closes.
    if (meta.deadline + BURN_CHOICE_WINDOW_SECONDS > now) return;
    try {
      await this.client.rpcIx(
        this.client.program.methods.abandonProposedBurn().accounts({
          caller: this.client.payer.publicKey,
          vault: this.vault,
          globalState: this.client.globalState,
          burnRequest: pda,
          systemProgram: SystemProgram.programId,
        }),
        []
      );
      this.releasePayoutReservation(id);
      this.log(`[burn ${id.slice(0, 8)}] abandon_proposed_burn confirmed (expired proposal)`);
    } catch (e) {
      this.log(`[burn ${id.slice(0, 8)}] abandon_proposed_burn failed: ${e.message}`);
    }
  }

  // ── Stage 2: committed → finalize_burn ──────────────────────────────────
  async finalize(id, pda, req, meta) {
    let entry = this.store.get(id);
    if (!entry?.lpSecret) {
      this.log(`[burn ${id.slice(0, 8)}] committed but no persisted lpSecret — cannot finalize`);
      return;
    }
    const cur = await this.refreshReq(pda);
    if (accounts.statusName(cur.status) !== 'committed') {
      this.log(`[burn ${id.slice(0, 8)}] status moved to ${accounts.statusName(cur.status)} before finalize — skipping`);
      return;
    }

    // A user confirmation does NOT end the payout duty. If proposal-time payout
    // construction failed transiently (unlocked change, wallet timeout, daemon
    // restart), re-enter the idempotent payout machine here while the on-chain
    // reveal is still possible. Paying after confirmation is safe: it is the
    // exact payment the user already locked in by committing.
    const finalizeGraceSeconds = Number(process.env.BURN_FINALIZE_GRACE_SECONDS || 600);
    // claim_slashed_collateral opens at deadline + grace. Stop signing early enough
    // that a reveal cannot land after that and publish the secret in a failed tx,
    // which would hand the user both the XMR and the par collateral.
    const revealMarginSeconds = Number(process.env.BURN_REVEAL_MARGIN_SECONDS || 180);
    const finalDeadline = meta.deadline + finalizeGraceSeconds - revealMarginSeconds;
    const now = Math.floor(Date.now() / 1000);
    if (now >= finalDeadline) {
      await this.alerter.alert(
        `burn-finalize-expired:${id}`,
        `CRITICAL: committed burn ${id} passed its finalize deadline without secret reveal`,
        { burn: id, deadline: meta.deadline, finalizeGraceSeconds }
      );
      this.log(`[burn ${id.slice(0, 8)}] finalize deadline passed — on-chain reveal is no longer possible`);
      return;
    }
    if (process.env.SKIP_BURN_XMR_SEND !== '1') {
      const payoutReady = await this.ensurePayout(id, req, meta);
      entry = this.store.get(id) || {};
      if (!payoutReady) {
        const remaining = finalDeadline - now;
        this.store.set(id, {
          payoutMissing: true,
          payoutError: `committed burn payout state is ${entry.payoutState || 'none'}; refusing to reveal secret`,
        });
        if (remaining < 3600) {
          await this.alerter.alert(
            `burn-payout-unpaid-late:${id}`,
            `CRITICAL: committed burn ${id} is unpaid with ${remaining}s left before slash finality`,
            { burn: id, remainingSeconds: remaining, payoutState: entry.payoutState || 'none' }
          );
        }
        this.log(`[burn ${id.slice(0, 8)}] committed but payout is not relayed — retrying payout next tick`);
        return;
      }
    }

    // Defense in depth: finalize reveals the LP secret, which is what makes the
    // shared XMR spendable by the user. Reveal only after the idempotent payout
    // state machine reached `relayed`, and re-prove daemon visibility with the
    // saved transaction key immediately before revealing.
    if (process.env.SKIP_BURN_XMR_SEND !== '1') {
      if (entry.payoutState !== 'relayed' || !entry.moneroTxHash) {
        this.store.set(id, {
          payoutMissing: true,
          payoutError: `committed burn payout state is ${entry.payoutState || 'none'}; refusing to reveal secret`,
        });
        this.log(`[burn ${id.slice(0, 8)}] committed but payout is not relayed — refusing to reveal secret`);
        return;
      }
      const sharedAddress = entry.sharedAddress || meta.sharedAddress;
      const expected = BigInt(req.xmrAmount.toString());
      const provePayment = async () => {
        if (!entry.moneroTxKey || !sharedAddress) return null;
        const proof = await moneroWallet.checkTxKey(entry.moneroTxHash, entry.moneroTxKey, sharedAddress);
        return proof.received >= expected && (proof.inPool || proof.confirmations > 0) ? proof : null;
      };
      let proof = await provePayment().catch(() => null);
      if (!proof && entry.moneroTxMetadata) {
        // The tx may have been dropped after a timeout/restart boundary. Relaying
        // the same metadata is idempotent, unlike constructing a second payment.
        await moneroWallet.relayPayout(entry.moneroTxMetadata).catch(() => null);
        proof = await provePayment().catch(() => null);
      }
      if (proof) {
        this.store.set(id, { payoutMissing: false, payoutError: null });
      } else {
        this.store.set(id, {
          payoutMissing: true,
          payoutError: 'payout tx could not be proven in pool/chain; refusing to reveal secret',
        });
        await this.alerter.alert(
          `burn-payout-unproven:${id}`,
          `CRITICAL: committed burn ${id} has no pool/chain-proven payout; secret reveal blocked`,
          { burn: id, txHash: entry.moneroTxHash || null }
        );
        this.log(`[burn ${id.slice(0, 8)}] payout tx not proven in pool/chain — refusing to reveal secret`);
        return;
      }
    }
    const secret = Buffer.from(entry.lpSecret.replace(/^0x/, ''), 'hex');
    // Use the split reveal/settle path. If settlement later reverts on vault
    // state, the secret is already committed by a successful reveal transaction
    // rather than appearing only in a failed combined transaction.
    await this.client.rpcIx(
      this.client.program.methods.revealBurnSecret(Array.from(secret))
        .accounts({
          caller: this.client.payer.publicKey,
          burnRequest: pda,
          globalState: this.client.globalState,
        }),
      []
    );
    await this.client.rpcIx(
      this.client.program.methods.settleBurn()
        .preInstructions([CU(400_000)])
        .accounts({
          caller: this.client.payer.publicKey,
          vaultLp: this.client.payer.publicKey,
          vault: this.vault,
          globalState: this.client.globalState,
          burnRequest: pda,
          userPendingReturns: this.client.pendingReturns(req.user),
          ...this.client.collateralAccounts(this.vault),
          tokenProgram: TOKEN_2022_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        }),
      []
    );
    this.log(`[burn ${id.slice(0, 8)}] reveal_burn_secret+settle_burn confirmed — user can sweep shared XMR`);
    meta.status = 'completed';
    meta.finalStatus = 'completed';
  }

  // ── Terminal: user revealed their secret (decline/slash) → LP sweeps back ─
  async sweepBack(id, req, meta) {
    this.releasePayoutReservation(id);
    const entry = this.store.get(id);
    const userSecret = Buffer.from(req.userSecret || []);
    if (userSecret.length !== 32 || userSecret.equals(ZERO32)) {
      if (!entry?.missingUserSecretLogged) {
        this.log(`[burn ${id.slice(0, 8)}] terminal burn has no on-chain user_secret — sweep-back waiting for the user's claim/reveal`);
        this.store.set(id, { missingUserSecretLogged: true });
      }
      meta.finalStatus = accounts.statusName(req.status);
      return;
    }
    if (!entry?.lpSecret) {
      this.log(`[burn ${id.slice(0, 8)}] user secret revealed but no lpSecret — cannot sweep back`);
      return;
    }
    if (entry.sweptBack) return;
    if (!moneroWallet.isWalletConfigured() || !cfg.lpMoneroAddress) {
      if (entry.sweepSkippedLogged) return;
      this.log(`[burn ${id.slice(0, 8)}] sweep-back skipped (no wallet / LP_MONERO_ADDRESS unset)`);
      this.store.set(id, { sweepSkippedLogged: true });
      return;
    }
    try {
      let payoutHeight = Number(entry.moneroTxHeight || 0);
      if (!payoutHeight && entry.moneroTxHash) {
        payoutHeight = await moneroWallet.getTxHeight(entry.moneroTxHash).catch(() => 0);
        if (payoutHeight) this.store.set(id, { moneroTxHeight: payoutHeight });
      }
      const restoreHeight = payoutHeight || Number(entry.payoutScanHeight || 0);
      const res = await moneroWallet.sweepBurnShared({
        userSecretHex: leToBeHex(userSecret),
        lpSecretHex: entry.lpSecret.replace(/^0x/, ''),
        lpMainAddress: cfg.lpMoneroAddress,
        restoreHeight,
      });
      this.store.set(id, { sweptBack: res.swept, sweepTxs: res.txHashes, moneroTxHeight: payoutHeight || undefined });
      this.log(`[burn ${id.slice(0, 8)}] sweep-back: ${res.swept ? `recovered ${res.amount}` : 'nothing found'}`);
    } catch (e) {
      this.log(`[burn ${id.slice(0, 8)}] sweep-back failed: ${e.message} — retry next tick`);
    }
    meta.finalStatus = accounts.statusName(req.status);
  }
}
