#!/usr/bin/env node
// Create a fresh Monero wallet for the LP server
// Generates random keys, starts monero-wallet-rpc, creates wallet file

import { randomBytes, createHash } from 'crypto';
import { spawn, execSync } from 'child_process';
import { setTimeout } from 'timers/promises';
import * as ethers from 'ethers';
import 'dotenv/config';
import path from 'path';
import { fileURLToPath } from 'url';

// ─── Config ─────────────────────────────────────────────────────────────────
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const WALLET_DIR = process.env.MONERO_WALLET_DIR || path.join(SCRIPT_DIR, 'monero-wallets');
const WALLET_NAME = 'lp-wallet';

// SECURITY: never hardcode a wallet password in a tracked file. A previous revision
// of this script shipped `WALLET_PASSWORD = 'lp-wallet-password'` inside a public
// repository. That password is the only thing protecting the wallet's `.keys` file,
// which holds the Monero spend key — so a public default is equivalent to publishing
// the key material of anyone who ran this script unchanged.
// The password now comes from the environment (.env is gitignored) and a weak value
// is rejected outright.
const WALLET_PASSWORD = process.env.MONERO_WALLET_PASSWORD;

const RPC_PORT = 18082;
const DAEMON_URL = process.env.MONERO_DAEMON_ADDRESS || '127.0.0.1:18081'; // host:port, no https:// prefix

// ─── Generate Monero keys ───────────────────────────────────────────────────
// Monero private spend key = random 32 bytes
// Private view key = keccak256(spend_key)
// Address derived from public keys

export function generateKeys() {
  const ED25519_L = 2n ** 252n + 27742317777372353535851937790883648493n;

  function reduceLeScalar(bytes) {
    // Monero private keys are canonical little-endian scalars modulo l.
    const n = BigInt('0x' + Buffer.from(bytes).reverse().toString('hex')) % ED25519_L;
    return Buffer.from(n.toString(16).padStart(64, '0'), 'hex').reverse();
  }

  const spendKeyReduced = reduceLeScalar(randomBytes(32));
  // Monero derives the private view key as sc_reduce32(keccak256(private_spend_key_le)).
  const viewKeyReduced = reduceLeScalar(Buffer.from(ethers.keccak256(spendKeyReduced).slice(2), 'hex'));

  return {
    spendKey: spendKeyReduced.toString('hex'),
    viewKey: viewKeyReduced.toString('hex'),
  };
}

// We need @noble/ed25519 to derive the address from keys
export async function deriveAddress(spendKeyHex, viewKeyHex) {
  const ed = await import('@noble/ed25519');
  if (!ed.etc.sha512Sync) {
    ed.etc.sha512Sync = (...m) => createHash('sha512').update(Buffer.concat(m)).digest();
  }

  const spendPriv = Buffer.from(spendKeyHex, 'hex');
  const viewPriv = Buffer.from(viewKeyHex, 'hex');

  // Monero uses direct scalar multiplication (scalar * G), NOT ed.getPublicKey()
  // which uses SHA512-based Ed25519 key derivation.
  const ED25519_L = 2n ** 252n + 27742317777372353535851937790883648493n;
  const G = ed.ExtendedPoint.BASE;

  function scalarToPubKey(scalarBytes) {
    const le = Buffer.from(scalarBytes).reverse();
    const s = BigInt('0x' + le.toString('hex')) % ED25519_L;
    return Buffer.from(G.multiply(s).toRawBytes());
  }

  const publicSpend = scalarToPubKey(spendPriv);
  const publicView = scalarToPubKey(viewPriv);

  // Simple base58 encode for Monero address (network byte 0x12 for mainnet)
  const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  function base58Encode(data) {
    function encodeBlock(block) {
      let num = 0n;
      for (let i = 0; i < block.length; i++) {
        num = num * 256n + BigInt(block[i]);
      }
      let encoded = '';
      while (num > 0n) {
        const remainder = num % 58n;
        num = num / 58n;
        encoded = ALPHABET[Number(remainder)] + encoded;
      }
      const ENCODED_BLOCK_SIZES = [0, 2, 3, 5, 6, 7, 9, 10, 11];
      const targetLen = ENCODED_BLOCK_SIZES[block.length];
      while (encoded.length < targetLen) encoded = '1' + encoded;
      return encoded;
    }
    const BLOCK_SIZE = 8;
    let result = '';
    for (let i = 0; i < data.length; i += BLOCK_SIZE) {
      result += encodeBlock(data.slice(i, i + BLOCK_SIZE));
    }
    return result;
  }

  function keccak256(data) {
    return Buffer.from(ethers.keccak256(data).slice(2), 'hex');
  }

  const networkByte = 0x12; // mainnet
  const data = Buffer.concat([Buffer.from([networkByte]), publicSpend, publicView]);
  const checksum = keccak256(data).slice(0, 4);
  const addressBytes = Buffer.concat([data, checksum]);

  return base58Encode(addressBytes);
}

// ─── Wallet RPC Helper ──────────────────────────────────────────────────────

async function walletRpc(url, method, params = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: '0', method, params }),
  });
  const data = await res.json();
  if (data.error) {
    throw new Error(`RPC error: ${JSON.stringify(data.error)}`);
  }
  return data.result;
}

// ─── Main ───────────────────────────────────────────────────────────────────

async function main() {
  console.log('=== WrapSynth LP Monero Wallet Creation ===\n');

  if (!WALLET_PASSWORD || WALLET_PASSWORD.length < 16) {
    console.error(
      '\nRefusing to create a wallet with a weak or hardcoded password.\n' +
      '  Set MONERO_WALLET_PASSWORD in lp-server-js/.env (>= 16 chars).\n' +
      '  Generate one with:  openssl rand -hex 24\n'
    );
    process.exit(1);
  }

  // 1. Generate keys
  console.log('1. Generating random Monero keys...');
  const keys = generateKeys();
  const address = await deriveAddress(keys.spendKey, keys.viewKey);

  console.log(`   Address:  ${address}`);
  console.log(`   SpendKey: ${keys.spendKey}`);
  console.log(`   ViewKey:  ${keys.viewKey}`);

  // 2. Start monero-wallet-rpc in background
  console.log('\n2. Starting monero-wallet-rpc...');
  console.log(`   Wallet dir: ${WALLET_DIR}`);
  console.log(`   RPC port:   ${RPC_PORT}`);

  const daemonSsl = process.env.MONERO_DAEMON_SSL || null;
  const daemonSslArgs = daemonSsl ? ['--daemon-ssl', daemonSsl] : [];
  const allowAnyCertArgs = process.env.MONERO_DAEMON_SSL_ALLOW_ANY_CERT === 'true' ? ['--daemon-ssl-allow-any-cert'] : [];
  const daemonIsLocal = /^(127\.0\.0\.1|localhost)(:|$)/.test(DAEMON_URL);
  const trustedDaemonArgs = daemonIsLocal ? ['--trusted-daemon'] : [];
  const rpcProcess = spawn('monero-wallet-rpc', [
    '--wallet-dir', WALLET_DIR,
    '--rpc-bind-port', String(RPC_PORT),
    '--rpc-bind-ip', '127.0.0.1',
    '--daemon-address', DAEMON_URL,
    ...trustedDaemonArgs,
    ...daemonSslArgs,
    ...allowAnyCertArgs,
    '--disable-rpc-login',
    '--non-interactive',
  ], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });

  rpcProcess.stderr.on('data', (data) => {
    // Monero logs to stderr
    const line = data.toString().trim();
    if (line.includes('ERROR') || line.includes('error')) {
      console.error('   [wallet-rpc]', line);
    }
  });

  // Wait for RPC to be ready
  const rpcUrl = `http://127.0.0.1:${RPC_PORT}/json_rpc`;
  let ready = false;
  for (let i = 0; i < 30; i++) {
    await setTimeout(500);
    try {
      await walletRpc(rpcUrl, 'get_version', {});
      ready = true;
      console.log('   ✅ Wallet RPC ready');
      break;
    } catch (e) {
      // not ready yet
    }
  }

  if (!ready) {
    rpcProcess.kill();
    throw new Error('wallet-rpc did not become ready within 15s');
  }

  // 3. Create wallet from keys (this also opens it)
  console.log('\n3. Creating wallet from keys...');
  try {
    await walletRpc(rpcUrl, 'generate_from_keys', {
      filename: WALLET_NAME,
      address: address,
      spendkey: keys.spendKey,
      viewkey: keys.viewKey,
      password: WALLET_PASSWORD,
      language: 'English',
      restore_height: 3690000, // approximate mainnet height from a while ago
    });
    console.log('   ✅ Wallet created and opened');
  } catch (e) {
    if (e.message.includes('already exists')) {
      console.log('   ℹ️ Wallet already exists, opening it...');
      await walletRpc(rpcUrl, 'open_wallet', {
        filename: WALLET_NAME,
        password: WALLET_PASSWORD,
      });
      console.log('   ✅ Wallet opened');
    } else {
      rpcProcess.kill();
      throw e;
    }
  }

  // 5. Get balance
  console.log('\n5. Checking balance...');
  try {
    const balance = await walletRpc(rpcUrl, 'get_balance', { account_index: 0 });
    console.log(`   Balance: ${balance.balance} (unlocked: ${balance.unlocked_balance})`);
  } catch (e) {
    console.log(`   ⚠️ Could not get balance: ${e.message}`);
  }

  // 6. Write .env file for lp-server-js
  console.log('\n6. Writing lp-server-js/.env...');
  const envContent = `# WrapSynth LP Server Configuration
# Auto-generated by create-monero-wallet.js

# Required: Private key of the LP vault wallet (0x...)
PRIVATE_KEY=

# Per-chain EVM RPC URLs used by chains.json (adjust for your deployment)
BASE_RPC_URLS=https://mainnet.base.org
BNB_RPC_URLS=https://bsc-dataseed.binance.org
ETH_RPC_URLS=https://ethereum-rpc.publicnode.com

# Burn auto-processing (event-driven — no HTTP server)
AUTO_PROCESS_BURNS=true
BURN_PROPOSE_DELAY_MS=5000
BURN_FINALIZE_DELAY_MS=30000

# LP Ed25519 public keys for burn operations (optional)
# BURN_LP_PUBLIC_SPEND_KEY=
# BURN_LP_PUBLIC_VIEW_KEY=

# Monero wallet RPC URL
MONERO_WALLET_RPC_URL=${rpcUrl}

# Optional: monero-wallet-rpc HTTP basic auth
# MONERO_WALLET_RPC_USER=
# MONERO_WALLET_RPC_PASSWORD=

# ─── MONERO WALLET KEYS (BACK THESE UP!) ────────────────────────────────────
# These keys control the LP's Monero funds. Keep them secure.
MONERO_SPEND_KEY=${keys.spendKey}
MONERO_VIEW_KEY=${keys.viewKey}
`;

  const fs = await import('fs');
  const envPath = path.join(SCRIPT_DIR, '.env');
  const generatedEnvPath = path.join(SCRIPT_DIR, '.env.generated-monero-wallet');
  const outputPath = fs.existsSync(envPath) ? generatedEnvPath : envPath;
  if (fs.existsSync(envPath)) {
    console.log('   Existing .env detected — refusing to overwrite operator configuration.');
  }
  fs.writeFileSync(outputPath, envContent, { mode: 0o600 });
  console.log(`   ✅ Written to ${outputPath}`);

  // 7. Print summary
  console.log('\n=== Wallet Summary ===');
  console.log(`Address:     ${address}`);
  console.log(`Spend Key:   ${keys.spendKey}`);
  console.log(`View Key:    ${keys.viewKey}`);
  console.log(`Wallet File: ${WALLET_DIR}/${WALLET_NAME}`);
  console.log(`RPC URL:     ${rpcUrl}`);
  console.log('\n⚠️  IMPORTANT:');
  console.log('   - This is a FRESH wallet with 0 XMR balance.');
  console.log('   - To use for burns, you need to fund it with XMR.');
  console.log('   - BACK UP THE SPEND KEY — it is the only way to recover funds.');
  console.log(`\n   Wallet RPC is running on port ${RPC_PORT}.`);
  console.log('   Press Ctrl+C to stop it, or leave it running in the background.');
  console.log('   To restart later:');
  console.log(`   monero-wallet-rpc --wallet-file ${WALLET_DIR}/${WALLET_NAME} --password "${WALLET_PASSWORD}" --rpc-bind-port ${RPC_PORT} --disable-rpc-login --daemon-address ${DAEMON_URL}`);

  // Keep process alive
  console.log('\nWallet RPC running. Waiting...');
  await new Promise(() => {});
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error('\n❌ Error:', err.message);
    process.exit(1);
  });
}
