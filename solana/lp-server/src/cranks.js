// cranks.js — periodic housekeeping: time-outs, sweeps, reconciliation.
//
// These instructions are all on-chain but nobody calls them unless a process
// like this does. Each is gated by on-chain conditions (deadline checks), so
// calling early is harmless — the program rejects and we try again next tick.
//
//   mint pending/keyProvided/secretRevealed past timeout → cancel_mint;
//   ready mints wait for timeout + READY_CANCEL_GRACE_SECONDS so an in-flight
//   user reveal does not fail after publishing its secret in calldata
//     (cancel_mint does an inline finalize for secretRevealed — user payout
//     still lands even when the LP path stalled)
//   keyCancelled mint + persisted lpSecret → abandon_key_provided_mint
//     (claims the parked griefing deposit for the LP and publishes lp_secret
//     on-chain so the user can recover their XMR)
//   expiredReady past second timeout → sweep_unclaimed_expired_mint
//   committed burn past deadline → force_settle_burn (permissionless)
//   every N ticks → reconcile_global_debt (authority only — skipped if our
//     signer isn't the protocol authority)

import anchor from '@coral-xyz/anchor';
import { SystemProgram, ComputeBudgetProgram, Transaction } from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountInstruction,
} from '@solana/spl-token';
import { accounts } from '../../client/client.js';
import { cfg } from './config.js';
import { sendAndConfirm } from '../../client/connection.js';
import { Alerter } from './alerts.js';

const CU = (u) => ComputeBudgetProgram.setComputeUnitLimit({ units: u });
const hex = (arr) => Buffer.from(arr).toString('hex');
const RECONCILE_EVERY_TICKS = 40; // ~10 min at 15s poll
// Program constants these permissionless cleanups wait on.
const SECRET_RACE_GRACE = Number(process.env.SECRET_RACE_GRACE_SECONDS || 900);
const BURN_FINALIZE_GRACE = Number(process.env.BURN_FINALIZE_GRACE_SECONDS || 600);
const BURN_CHOICE_WINDOW = Number(process.env.BURN_CHOICE_WINDOW_SECONDS || 86_400);
const SLASH_CLAIM_EXPIRY = Number(process.env.SLASH_CLAIM_EXPIRY_SECONDS || 180 * 86_400);

/** Which permissionless cleanup, if any, an unresolved burn is due for. */
export function burnCleanupDue(status, req, now) {
  const deadline = Number(req.deadline.toString());
  const revealed = Buffer.from(req.revealedSecret || []).some((b) => b !== 0);
  const claim = BigInt((req.auctionSlashClaim ?? 0).toString());
  if (status === 'requested' && now >= deadline + BURN_CHOICE_WINDOW) return 'abortBurn';
  if (status === 'committed' && !revealed
    && now >= deadline + BURN_FINALIZE_GRACE + BURN_CHOICE_WINDOW) return 'parkExpiredCommit';
  if (status === 'slashed' && claim > 0n
    && now >= deadline + SLASH_CLAIM_EXPIRY + SECRET_RACE_GRACE) return 'expireSlashClaim';
  return null;
}

export function mintCancelDue(status, timeout, now, readyCancelGraceSeconds) {
  if (status === 'pending' || status === 'keyProvided' || status === 'secretRevealed') {
    return now >= timeout;
  }
  if (status === 'ready') return now >= timeout + readyCancelGraceSeconds;
  return false;
}

export class Cranks {
  constructor({ client, vault, mintStore, log = console.log }) {
    this.client = client;
    this.vault = vault;
    this.mintStore = mintStore;
    this.log = log;
    this.tickCount = 0;
    this.missingSecretWarned = new Set();
    this.coLpFloorBlockedLogAt = new Map();
    this.alerter = new Alerter({
      log,
      webhookUrl: cfg.alertWebhookUrl,
      repeatMs: cfg.alertRepeatMs,
    });
  }

  async deadlineAlert(kind, id, deadline, now, action) {
    const remaining = deadline - now;
    if (remaining <= 0 || remaining > cfg.deadlineAlertSeconds) return;
    await this.alerter.alert(
      `${kind}:${id}:${deadline}`,
      `CRITICAL: ${kind} ${id} deadline in ${remaining}s — ${action}`,
      { kind, id, deadline, remaining, action }
    );
  }

  wsxmrAta = (owner) =>
    getAssociatedTokenAddressSync(this.client.wsxmrMint, owner, true, TOKEN_2022_PROGRAM_ID);

  async ensureAta(owner) {
    const ata = this.wsxmrAta(owner);
    if (!(await this.client.conn.getAccountInfo(ata))) {
      const tx = new Transaction().add(createAssociatedTokenAccountInstruction(
        this.client.payer.publicKey, ata, owner,
        this.client.wsxmrMint, TOKEN_2022_PROGRAM_ID));
      await sendAndConfirm(this.client.conn, tx, [this.client.payer]);
      this.log(`[crank] created wsXMR ATA for ${owner.toBase58().slice(0, 8)}`);
    }
    return ata;
  }

  async tick() {
    this.tickCount++;
    const now = Math.floor(Date.now() / 1000);

    // ── Mint timeouts ──────────────────────────────────────────────────────
    const mints = await this.client.fetchRetry(() =>
      this.client.scanMintRequests(this.vault,
        new Set(['pending', 'keyProvided', 'ready', 'secretRevealed', 'keyCancelled', 'expiredReady']))
    ).catch((e) => {
      this.log(`[crank] mint scan failed: ${e.message}`);
      return [];
    });
    for (const { pubkey, request: req } of mints) {
      const id = pubkey.toBase58().slice(0, 8); // PDA-labeled: request ids are client-chosen and can collide
      const status = accounts.statusName(req.status);
      const timeout = Number(req.timeout.toString());
      try {
        if (status === 'keyCancelled') {
          await this.deadlineAlert(
            'mint-claim-window', id, timeout, now,
            'publish lpSecret/abandon the keyed mint before the user can reclaim the parked deposit'
          );
        } else if (status === 'expiredReady') {
          await this.deadlineAlert(
            'expired-ready-claim-window', id, timeout, now,
            'claim the griefing deposit before sweep_unclaimed_expired_mint pays it away'
          );
        }
        const cancelDue = mintCancelDue(status, timeout, now, cfg.readyCancelGraceSeconds);
        if (cancelDue) {
          await this.cancelMint(id, pubkey, req);
        } else if (status === 'keyCancelled' && now < timeout) {
          await this.abandonKeyed(id, pubkey, req);
        } else if (status === 'keyCancelled' && now >= timeout + SECRET_RACE_GRACE) {
          await this.client.rpcIx(
            this.client.program.methods.reclaimParkedDeposit().accounts({
              caller: this.client.payer.publicKey,
              vault: this.vault,
              globalState: this.client.globalState,
              mintRequest: pubkey,
              initiatorReturns: this.client.pendingReturns(req.initiator),
              ...this.client.collateralAccounts(this.vault),
              tokenProgram: TOKEN_2022_PROGRAM_ID,
              systemProgram: SystemProgram.programId,
            }),
            []
          );
          this.log(`[crank] reclaimed parked deposit for expired key-cancelled mint ${id}`);
        } else if (status === 'expiredReady' && now < timeout) {
          await this.claimExpiredReady(id, pubkey, req);
        } else if (status === 'expiredReady' && now >= timeout + SECRET_RACE_GRACE) {
          await this.client.rpcIx(
            this.client.program.methods.sweepUnclaimedExpiredMint().accounts({
              caller: this.client.payer.publicKey,
              vault: this.vault,
              globalState: this.client.globalState,
              mintRequest: pubkey,
              initiatorReturns: this.client.pendingReturns(req.initiator),
              ...this.client.collateralAccounts(this.vault),
              tokenProgram: TOKEN_2022_PROGRAM_ID,
              systemProgram: SystemProgram.programId,
            }),
            []
          );
          this.log(`[crank] swept expired mint ${id}`);
        }
      } catch (e) {
        this.log(`[crank] mint ${id} (${status}) crank failed: ${e.message}`);
      }
    }

    // ── Burn settlement: committed with revealed secret → settle_burn ──────
    const burns = await this.client.fetchRetry(() =>
      this.client.scanBurnRequests(this.vault, new Set(['requested', 'proposed', 'committed', 'cancelled', 'slashed']))
    ).catch((e) => {
      this.log(`[crank] burn scan failed: ${e.message}`);
      return [];
    });
    for (const { pubkey, request: req } of burns) {
      const id = pubkey.toBase58().slice(0, 8); // PDA-labeled: request ids are client-chosen and can collide
      const status = accounts.statusName(req.status);
      const deadline = Number(req.deadline.toString());
      if (status === 'requested') {
        await this.deadlineAlert(
          'burn-propose-deadline', id, deadline, now,
          'propose the burn hash/keys before force_settle_burn pays par to the user'
        );
      } else if (status === 'proposed') {
        await this.deadlineAlert(
          'burn-user-confirm-window', id, deadline, now,
          'watch the shared address and be ready to abandon/reclaim after the user confirm window'
        );
      }
      if (status === 'cancelled') {
        // F8: an abandoned proposed burn leaves the originally burned wsXMR
        // supply unmatched by vault debt only until the late-claim window ends.
        // After that, anyone may close the claim and extinguish the debt. The
        // LP crank performs that finalizer so debt cannot become permanently
        // unburnable merely because nobody else notices the expiry.
        const abandoned = !!req.abandoned;
        const ABANDONED_CLAIM_WINDOW = 30 * 86400;
        if (abandoned && now >= deadline + ABANDONED_CLAIM_WINDOW) {
          try {
            await this.client.rpcIx(
              this.client.program.methods.expireAbandonedBurn().accounts({
                caller: this.client.payer.publicKey,
                vault: this.vault,
                globalState: this.client.globalState,
                burnRequest: pubkey,
                systemProgram: SystemProgram.programId,
              }),
              []
            );
            this.log(`[crank] expired abandoned burn ${id}; extinguished stranded debt`);
          } catch (e) {
            this.log(`[crank] expire_abandoned_burn ${id} failed: ${e.message}`);
          }
        }
        continue;
      }
      const cleanup = burnCleanupDue(status, req, now);
      if (cleanup) {
        try {
          const accs = { caller: this.client.payer.publicKey, vault: this.vault, globalState: this.client.globalState, burnRequest: pubkey };
          if (cleanup === 'abortBurn') {
            Object.assign(accs, {
              wsxmrMint: this.client.wsxmrMint,
              userWsxmrAta: await this.ensureAta(req.user),
              tokenProgram: TOKEN_2022_PROGRAM_ID,
              systemProgram: SystemProgram.programId,
            });
          }
          await this.client.rpcIx(this.client.program.methods[cleanup]().accounts(accs), []);
          this.log(`[crank] ${cleanup} ${id}; freed burn lock`);
        } catch (e) {
          this.log(`[crank] ${cleanup} ${id} failed: ${e.message}`);
        }
        continue;
      }
      if (status !== 'committed') continue;
      const hasSecret = Buffer.from(req.revealedSecret).some((b) => b !== 0);
      if (!hasSecret) continue;
      try {
        await this.client.rpcIx(
          this.client.program.methods.settleBurn().accounts({
            caller: this.client.payer.publicKey,
            vaultLp: this.client.payer.publicKey,
            vault: this.vault,
            globalState: this.client.globalState,
            burnRequest: pubkey,
            userPendingReturns: this.client.pendingReturns(req.user),
            ...this.client.collateralAccounts(this.vault),
            tokenProgram: TOKEN_2022_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
          }),
          []
        );
        this.log(`[crank] settled revealed burn ${id}`);
      } catch (e) {
        this.log(`[crank] settle_burn ${id} failed: ${e.message}`);
      }
    }

    // ── Co-LP requests: fulfill live requests and cancel expired ones ───────
    // No off-chain approval is involved: the user's wsXMR is already escrowed,
    // and the program enforces the exact pool-proportional collateral amount.
    try {
      const colpReqs = await this.client.scanCoLpRequests(this.vault, new Set(['requested']));
      for (const { pubkey, account: req } of colpReqs) {
        const id = pubkey.toBase58().slice(0, 8); // PDA-labeled: request ids are client-chosen and can collide
        const deadline = Number(req.deadline.toString());
        try {
          if (now > deadline) {
            await this.client.rpcIx(
              this.client.program.methods.cancelCoLpRequest().accounts({
                caller: this.client.payer.publicKey,
                vault: this.vault,
                coLpRequest: pubkey,
                globalState: this.client.globalState,
                marketPool: this.client.marketPool,
                wsxmrMint: this.client.wsxmrMint,
                userWsxmrAta: this.wsxmrAta(req.user),
                colpRequestEscrow: this.client.coLpRequestEscrow,
                tokenProgram: TOKEN_2022_PROGRAM_ID,
              }),
              []
            );
            this.log(`[crank] cancelled expired co-LP request ${id}`);
            continue;
          }

          const pool = await this.client.fetchRetry(() =>
            this.client.program.account.marketPool.fetch(this.client.marketPool));
          const wr = BigInt(pool.wsxmrReserve.toString());
          const cr = BigInt(pool.collateralReserve.toString());
          if (!wr || !cr) continue;
          const w = BigInt(req.wsxmrAmount.toString());
          const exact = (w * cr + wr - 1n) / wr;
          const floor = BigInt(req.minCollateralAmount.toString());
          if (exact < floor) {
            // This is a deterministic user-protection failure, not a transient
            // simulation race. Keep waiting in case the pool price rises back
            // above the user's floor, but do not pay for a failing simulation
            // every crank tick.
            const key = pubkey.toBase58();
            const last = this.coLpFloorBlockedLogAt.get(key) || 0;
            if (Date.now() - last > 300_000) {
              this.coLpFloorBlockedLogAt.set(key, Date.now());
              this.log(`[crank] co-LP request ${id} waiting: exact collateral ${exact} is below user floor ${floor}`);
            }
            continue;
          }
          const pos = this.client.coLpPositionPda(this.vault, req.user, BigInt(req.positionNonce.toString()));
          await this.client.rpcIx(
            this.client.program.methods.fulfillCoLp(new anchor.BN(exact.toString())).preInstructions([CU(400_000)]).accounts({
              lp: this.client.payer.publicKey,
              vault: this.vault,
              globalState: this.client.globalState,
              marketPool: this.client.marketPool,
              coLpRequest: pubkey,
              coLpPosition: pos,
              collateralMint: this.client.collateralMint,
              wsxmrMint: this.client.wsxmrMint,
              vaultCollateralEscrow: this.client.vaultCollateralEscrow(this.vault),
              marketCollateralVault: this.client.marketCollateralVault,
              marketWsxmrVault: this.client.marketWsxmrVault,
              colpRequestEscrow: this.client.coLpRequestEscrow,
              collateralTokenProgram: TOKEN_PROGRAM_ID,
              tokenProgram: TOKEN_2022_PROGRAM_ID,
              systemProgram: SystemProgram.programId,
            }),
            []
          );
          this.log(`[crank] fulfilled co-LP request ${id} with ${exact} collateral units`);
        } catch (e) {
          this.log(`[crank] co-LP request ${id} processing failed: ${e.message}`);
        }
      }
    } catch (e) {
      this.log(`[crank] co-LP scan failed: ${e.message}`);
    }

    // ── Global debt reconciliation (authority only) ────────────────────────
    if (this.tickCount % RECONCILE_EVERY_TICKS === 0) {
      try {
        const gs = await this.client.fetchRetry(() =>
          this.client.program.account.globalState.fetch(this.client.globalState));
        if (gs.authority.equals(this.client.payer.publicKey)) {
          const vaults = await this.client.fetchRetry(() =>
            this.client.program.account.vault.all());
          await this.client.rpcIx(
            this.client.program.methods
              .reconcileGlobalDebt()
              .accounts({
                authority: this.client.payer.publicKey,
                globalState: this.client.globalState,
              })
              .remainingAccounts(
                vaults.map((v) => ({
                  pubkey: v.publicKey,
                  isWritable: false,
                  isSigner: false,
                }))
              ),
            []
          );
          this.log(`[crank] reconcile_global_debt ok (${vaults.length} vaults)`);
        }
      } catch (e) {
        this.log(`[crank] reconcile failed: ${e.message}`);
      }
    }
  }

  async cancelMint(id, pda, req) {
    const initiatorReturns = this.client.pendingReturns(req.initiator);
    if (!(await this.client.conn.getAccountInfo(initiatorReturns))) {
      // PendingReturns must exist — user init is required before initiate, so
      // a missing account means this request is malformed; skip.
      this.log(`[crank] mint ${id}: initiator pending-returns missing, skipping cancel`);
      return;
    }
    // Both wsXMR ATAs are required accounts regardless of status branch.
    const recipientAta = await this.ensureAta(req.recipient);
    const lpAta = await this.ensureAta(this.client.payer.publicKey);
    await this.client.rpcIx(
      this.client.program.methods.cancelMint().preInstructions([CU(400_000)]).accounts({
        caller: this.client.payer.publicKey,
        vault: this.vault,
        globalState: this.client.globalState,
        marketPool: this.client.marketPool,
        mintRequest: pda,
        initiatorReturns,
        wsxmrMint: this.client.wsxmrMint,
        recipientWsxmrAta: recipientAta,
        lpWsxmrAta: lpAta,
        ...this.client.collateralAccounts(this.vault),
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }),
      []
    );
    this.log(`[crank] cancel_mint ${id} confirmed`);
    // KeyProvided → KeyCancelled: LP now has a claim window on the parked deposit.
    if (accounts.statusName(req.status) === 'keyProvided') {
      await this.abandonKeyed(id, pda);
    }
  }


  async claimExpiredReady(id, pda, req) {
    const key = pda.toBase58();
    const entry = this.mintStore.get(key);
    if (!entry?.lpSecret) {
      const prior = this.mintStore.get(key) || {};
      if (!prior.manualRecoveryRequired) {
        this.mintStore.set(key, {
          requestId: key,
          lastKnownStatus: 'expiredReady',
          manualRecoveryRequired: true,
          manualRecoveryReason: 'expiredReady mint has no persisted LP secret; par lock will be swept to user',
        });
      }
      if (!this.missingSecretWarned.has(id)) {
        this.log(`[crank] CRITICAL: mint ${id} expiredReady but no lpSecret persisted — cannot claim griefing deposit/par lock`);
        this.missingSecretWarned.add(id);
      }
      return;
    }
    const lpSecret = Buffer.from(entry.lpSecret.replace(/^0x/, ''), 'hex');
    await this.client.rpcIx(
      this.client.program.methods.claimGriefingDeposit(Array.from(lpSecret)).accounts({
        lp: this.client.payer.publicKey,
        vault: this.vault,
        globalState: this.client.globalState,
        mintRequest: pda,
        lpReturns: this.client.pendingReturns(this.client.payer.publicKey),
        systemProgram: SystemProgram.programId,
      }),
      []
    );
    this.log(`[crank] claimed expired-ready mint ${id} — lpSecret published, user can recover XMR`);
  }

  async abandonKeyed(id, pda, req = null) {
    const key = pda.toBase58();
    const entry = this.mintStore.get(key);
    if (!entry?.lpSecret) {
      // This is terminal for the automated path: without the LP secret we can
      // never publish it or claim the parked deposit. Persist the manual state so
      // restarts do not keep rediscovering it as a new warning.
      const prior = this.mintStore.get(key) || {};
      if (!prior.manualRecoveryRequired) {
        this.mintStore.set(key, {
          requestId: key,
          lastKnownStatus: 'keyCancelled',
          manualRecoveryRequired: true,
          manualRecoveryReason: 'keyCancelled mint predates persistent LP secret storage',
        });
      }
      if (!prior.manualRecoveryRequired && !this.missingSecretWarned.has(id)) {
        this.log(`[crank] mint ${id} keyCancelled but no lpSecret persisted — marked manual-recovery-required`);
        this.missingSecretWarned.add(id);
      }
      return;
    }
    const lpSecret = Buffer.from(entry.lpSecret.replace(/^0x/, ''), 'hex');
    await this.client.rpcIx(
      this.client.program.methods.abandonKeyProvidedMint(Array.from(lpSecret)).accounts({
        lp: this.client.payer.publicKey,
        vault: this.vault,
        globalState: this.client.globalState,
        marketPool: this.client.marketPool,
        mintRequest: pda,
        lpReturns: this.client.pendingReturns(this.client.payer.publicKey),
        systemProgram: SystemProgram.programId,
      }),
      []
    );
    this.log(`[crank] abandoned keyed mint ${id} — parked deposit claimed, lpSecret published`);
  }
}
