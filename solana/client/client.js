// client.js — WrapSynthClient facade: connection + program + config + signer
// bundled with the pdas/secrets/accounts helpers. Both the LP server and the
// frontend (injected deps) use this surface.

import { PublicKey, SystemProgram } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import * as conn_ from './connection.js';
import * as pdas from './pdas.js';
import * as accounts from './accounts.js';
import * as secrets from './secrets.js';
import * as events from './events.js';
import * as wsol from './wsol.js';
import { loadConfig, loadIdl, loadKeypair } from './config.js';

export { conn_, pdas, accounts, secrets, events, wsol };
export { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, SystemProgram, PublicKey };

export class WrapSynthClient {
  /**
   * @param {import('@solana/web3.js').Connection} conn
   * @param {import('@coral-xyz/anchor').Program} program
   * @param {object} cfg — parsed devnet config (loadConfig output)
   * @param {import('@solana/web3.js').Keypair|null} payer — signer for this process
   */
  constructor(conn, program, cfg, payer) {
    this.conn = conn;
    this.program = program;
    this.cfg = cfg;
    this.payer = payer;
    this.programId = program.programId;
    // Fail fast on a stale IDL: anchor.Program silently targets idl.address,
    // while every PDA in this client derives from cfg.programId. A mismatch
    // would send transactions to the wrong program (or a nonexistent one).
    if (cfg?.programId && !program.programId.equals(cfg.programId)) {
      throw new Error(
        `IDL/program mismatch: idl targets ${program.programId.toBase58()} but config programId is ${cfg.programId.toBase58()} — rebuild or sync the IDL`
      );
    }
  }

  /** Node convenience: build everything from devnet-config + a keypair file. */
  static fromDevnet(keypairFile, configPath) {
    const cfg = loadConfig(configPath);
    const payer = loadKeypair(keypairFile);
    const conn = conn_.makeConnection(cfg.rpc);
    const program = conn_.loadProgram(conn, payer, loadIdl());
    return new WrapSynthClient(conn, program, cfg, payer);
  }

  // ── PDAs ────────────────────────────────────────────────────────────────
  vaultPda = (lp) => pdas.vaultPda(lp, this.programId);
  vaultAllowlistPda = (lp) => pdas.vaultAllowlistPda(lp, this.programId);
  vaultCollateralEscrow = (vault) => pdas.vaultCollateralEscrowPda(vault, this.programId);
  solEscrow = () => pdas.solEscrowPda(this.programId);
  // Legacy alias — same PDA, pre-SOL naming
  vaultCollateralAta = (vault) => this.vaultCollateralEscrow(vault);
  pendingReturns = (owner) => pdas.pendingReturnsPda(owner, this.programId);
  mintRequestPda = (id, initiator) => pdas.mintRequestPda(id, initiator, this.programId);
  burnRequestPda = (id, user) => pdas.burnRequestPda(id, user, this.programId);
  coLpRequestPda = (id, user) => pdas.coLpRequestPda(id, user, this.programId);
  coLpPositionPda = (vault, user, nonce) => pdas.coLpPositionPda(vault, user, nonce, this.programId);
  get globalState() { return this.cfg.globalState; }
  get wsxmrMint() { return this.cfg.wsxmrMint; }
  get collateralMint() { return this.cfg.collateralMint; }
  get collateralDecimals() { return this.cfg.collateralDecimals; }
  get isNativeWsol() { return wsol.isNativeWsol(this.cfg.collateralMint); }
  get programCollateralVault() { return this.cfg.programCollateralVault; }
  get programCollateralAta() { return this.cfg.programCollateralVault; } // legacy alias
  get marketPool() { return this.cfg.marketPool; }
  get marketCollateralVault() { return new PublicKey(this.cfg.market.collateralVault); }
  get marketWsxmrVault() { return new PublicKey(this.cfg.market.wsxmrVault); }
  get coLpRequestEscrow() { return new PublicKey(this.cfg.market.coLpRequestEscrow); }

  nextNonce = () => pdas.nextRequestNonce(this.program, this.globalState);

  // ── Tx plumbing (HTTP confirm — see connection.js for why) ──────────────
  rpcIx = (builder, signers, opts) =>
    conn_.rpcIx(this.conn, builder, [this.payer, ...signers], opts);
  fetchRetry = conn_.fetchRetry;
  confirm = (sig) => conn_.confirm(this.conn, sig);

  // ── Request scanning ────────────────────────────────────────────────────
  scanMintRequests = (vault, statuses) =>
    accounts.scanMintRequests(this.conn, this.program, vault, statuses);
  scanBurnRequests = (vault, statuses) =>
    accounts.scanBurnRequests(this.conn, this.program, vault, statuses);
  scanCoLpRequests = async (vault, statuses = null) => {
    const rows = await accounts.scanCoLpRequests(this.conn, this.program, vault, statuses);
    // Preserve the program.account.*.all() shape used by cranks/frontend callers.
    return rows.map(({ pubkey, request }) => ({ pubkey, account: request }));
  };

  // ── Common account sets ──────────────────────────────────────────────────
  auctionPda = (vault) => pdas.auctionPda(vault, this.programId);
  auctionBondEscrow = (vault) => pdas.auctionBondEscrowPda(vault, this.programId);
  collateralAccounts(vault) {
    return {
      collateralMint: this.collateralMint,
      vaultCollateralEscrow: this.vaultCollateralEscrow(vault),
      collateralEscrow: this.programCollateralVault,
      collateralTokenProgram: TOKEN_PROGRAM_ID,
    };
  }
}
