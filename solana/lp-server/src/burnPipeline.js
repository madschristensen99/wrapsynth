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

import { SystemProgram, ComputeBudgetProgram } from '@solana/web3.js';
import { TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { secrets, accounts } from '../../client/client.js';
import * as moneroCrypto from '../moneroCrypto.js';
import * as moneroWallet from '../moneroWallet.js';
import { cfg } from './config.js';

const ACTIVE = new Set(['requested', 'proposed', 'committed']);
const TERMINAL = new Set(['completed', 'slashed', 'cancelled']);
const CU = (u) => ComputeBudgetProgram.setComputeUnitLimit({ units: u });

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
  }

  async tick() {
    const reqs = await this.client.fetchRetry(() =>
      this.client.scanBurnRequests(this.vault,
        new Set([...ACTIVE, 'slashed', 'cancelled']))
    );
    for (const { pubkey, request } of reqs) this.maybeProcess(pubkey, request);
    for (const id of this.tracked.keys()) {
      const e = this.tracked.get(id);
      if (e.finalStatus && TERMINAL.has(e.finalStatus)) this.tracked.delete(id);
    }
  }

  maybeProcess(pda, req) {
    const id = hex(req.requestId);
    if (this.inFlight.has(id)) return;
    const p = this.process(id, pda, req)
      .catch((e) => this.log(`[burn ${id.slice(0, 8)}] error: ${e.message ?? e}`))
      .finally(() => this.inFlight.delete(id));
    this.inFlight.set(id, p);
  }

  async process(id, pda, req) {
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
      const s = secrets.makeSecret();
      secret = s.secret;
      this.store.set(id, {
        lpSecret: '0x' + secret.toString('hex'),
        lpCommitment: '0x' + s.commitment.toString('hex'),
        lpPublicKey: '0x' + s.pubKey.toString('hex'),
        createdAt: Date.now(),
        xmrAmount: req.xmrAmount.toString(),
      });
      entry = this.store.get(id);
      this.log(`[burn ${id.slice(0, 8)}] generated + persisted burn secret`);
    }

    const lpPub = secrets.computePublicKey(secret);
    const commitment = secrets.computeCommitment(secret);

    // Solana burn payouts are recoverable only when the user's view key is the
    // same key as their spend key: the later user_secret reveal is then also the
    // private view key. The program enforces this for new requests; refuse to
    // pay any legacy/non-conforming request rather than stranding LP XMR.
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
    // unproposed shared address.
    if (chainSpend.equals(ZERO32)) {
      await this.client.rpcIx(
        this.client.program.methods.proposeHash(
          Array.from(commitment), Array.from(lpPub), Array.from(lpPub)
        ).accounts({ lp: lp.publicKey, vault: this.vault, burnRequest: pda }),
        []
      );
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
    const entry = this.store.get(id);
    if (entry?.moneroTxHash) {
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

    try {
      const payoutScanHeight = await moneroWallet.getDaemonHeight().catch(() => 0);
      const res = await moneroWallet.sendXmr({
        destination: meta.sharedAddress,
        amountAtomic: BigInt(req.xmrAmount.toString()),
      });
      this.store.set(id, {
        moneroTxHash: res.txHash,
        payoutScanHeight,
      });
      meta.moneroTxHash = res.txHash;
      meta.autoProcessError = null;
      this.log(`[burn ${id.slice(0, 8)}] XMR sent: ${res.txHash}`);
      return true;
    } catch (e) {
      meta.autoProcessError = 'xmr-send: ' + e.message;
      this.log(`[burn ${id.slice(0, 8)}] XMR send failed: ${e.message} — will retry next tick`);
      return false;
    }
  }

  async proposed(id, pda, req, meta) {
    await this.ensurePayout(id, req, meta);
    return this.checkProposedDeadline(id, pda, req, meta);
  }

  // ── Stage 1b: proposed waiting for user confirm — deadline check ─────────
  async checkProposedDeadline(id, pda, req, meta) {
    const now = Math.floor(Date.now() / 1000);
    if (meta.deadline > now) return; // still in user's confirm window
    // Deadline passed — LP can reclaim by abandoning the proposal.
    try {
      await this.client.rpcIx(
        this.client.program.methods.abandonProposedBurn().accounts({
          lp: this.client.payer.publicKey,
          vault: this.vault,
          globalState: this.client.globalState,
          burnRequest: pda,
          systemProgram: SystemProgram.programId,
        }),
        []
      );
      this.log(`[burn ${id.slice(0, 8)}] abandon_proposed_burn confirmed (expired proposal)`);
    } catch (e) {
      this.log(`[burn ${id.slice(0, 8)}] abandon_proposed_burn failed: ${e.message}`);
    }
  }

  // ── Stage 2: committed → finalize_burn ──────────────────────────────────
  async finalize(id, pda, req, meta) {
    const entry = this.store.get(id);
    if (!entry?.lpSecret) {
      this.log(`[burn ${id.slice(0, 8)}] committed but no persisted lpSecret — cannot finalize`);
      return;
    }
    const cur = await this.refreshReq(pda);
    if (accounts.statusName(cur.status) !== 'committed') {
      this.log(`[burn ${id.slice(0, 8)}] status moved to ${accounts.statusName(cur.status)} before finalize — skipping`);
      return;
    }
    // Defense in depth: finalize reveals the LP secret, which is what makes the
    // shared XMR spendable by the user. Never reveal it unless this process has
    // a recorded payout transaction. This guards against crashes/operator error
    // and against any frontend that confirms receipt prematurely.
    if (!entry.moneroTxHash && process.env.SKIP_BURN_XMR_SEND !== '1') {
      this.store.set(id, {
        payoutMissing: true,
        payoutError: 'committed burn has no recorded moneroTxHash; refusing to reveal secret',
      });
      this.log(`[burn ${id.slice(0, 8)}] committed but no payout tx recorded — refusing to reveal secret`);
      return;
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
