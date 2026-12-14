// config.js — devnet-config.json loading + keypair/env plumbing (Node only —
// the frontend gets its config injected instead of reading files).

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Keypair, PublicKey } from '@solana/web3.js';
import { solEscrowPda } from './pdas.js';
import { isNativeWsol } from './wsol.js';
import { validateExternalPools } from './externalPools.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SOLANA_ROOT = path.join(__dirname, '..');
export const DEFAULT_CONFIG_PATH = path.join(
  SOLANA_ROOT,
  'anchor-program',
  'devnet',
  'devnet-config.json'
);
const TARGET_IDL_PATH = path.join(
  SOLANA_ROOT,
  'anchor-program',
  'target',
  'idl',
  'wrapsynth_vault_manager.json'
);
const COMMITTED_IDL_PATH = path.join(
  SOLANA_ROOT,
  'anchor-program',
  'idl',
  'wrapsynth_vault_manager.json'
);
export const IDL_PATH = fs.existsSync(TARGET_IDL_PATH) ? TARGET_IDL_PATH : COMMITTED_IDL_PATH;
export const ORACLE_MOCK_IDL_PATH = null;

export function loadConfig(configPath = process.env.DEVNET_CONFIG || DEFAULT_CONFIG_PATH) {
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  return {
    raw: cfg,
    cluster: cfg.cluster,
    rpc: process.env.DEVNET_URL || cfg.rpc,
    programId: new PublicKey(cfg.programId),
    globalState: new PublicKey(cfg.globalState),
    wsxmrMint: new PublicKey(cfg.wsxmrMint),
    collateralMint: new PublicKey(cfg.collateralMint),
    collateralDecimals: Number(cfg.collateralDecimals ?? (isNativeWsol(cfg.collateralMint) ? 9 : 6)),
    collateralEscrow: new PublicKey(cfg.programCollateralVault ?? cfg.collateralEscrow ?? cfg.programCollateralAta),
    programCollateralVault: new PublicKey(cfg.programCollateralVault ?? cfg.collateralEscrow ?? cfg.programCollateralAta),
    programCollateralAta: new PublicKey(cfg.programCollateralVault ?? cfg.collateralEscrow ?? cfg.programCollateralAta),
    marketPool: new PublicKey(cfg.market?.pool ?? cfg.marketPool),
    solEscrow: solEscrowPda(new PublicKey(cfg.programId)),
    market: cfg.market,
    externalPools: validateExternalPools(cfg.externalPools),
    authority: new PublicKey(cfg.deployerAuthority ?? cfg.authority),
  };
}

export function loadIdl() {
  return JSON.parse(fs.readFileSync(IDL_PATH, 'utf8'));
}

export function loadKeypair(file) {
  return Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(file, 'utf8')))
  );
}
