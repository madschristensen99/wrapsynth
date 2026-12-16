"use strict";
// One-off: withdraw surplus backing from the seed vault and recycle it to admin
// so the distribution phase of devnet-seed can complete without new faucet funds.
process.env.WRAPSYNTH_PROGRAM_ID = process.env.WRAPSYNTH_PROGRAM_ID || "monerozbuBBb9c5dQMQUmtSMBGzPuFPgErGwwVA5vNc";
const path = require("path");
const anchor = require("@coral-xyz/anchor");
const { Transaction, SystemProgram } = require("@solana/web3.js");
const { TOKEN_PROGRAM_ID, NATIVE_MINT, getAssociatedTokenAddressSync, createCloseAccountInstruction, getAccount } = require("@solana/spl-token");
const L = require("./devnet-lib");

async function main() {
  const amountLamports = BigInt(process.argv[2] || "2500000000");
  const admin = L.adminKeypair();
  const conn = L.conn;
  const program = L.loadProgram(admin);
  const seedLp = L.loadKeypair(path.join(L.KEY_DIR, "oracle-lp-1.json"));
  const cfg = JSON.parse(require("fs").readFileSync(path.join(L.KEY_DIR, "devnet-config.json"), "utf8"));
  const globalState = new (require("@solana/web3.js").PublicKey)(cfg.globalState);
  const marketPool = new (require("@solana/web3.js").PublicKey)(cfg.marketPool || cfg.market.pool || cfg.market.marketPool);
  const collateralMint = NATIVE_MINT;
  const vault = L.findPda([L.VAULT_SEED, seedLp.publicKey.toBuffer()]);
  const vaultEscrow = L.findPda([L.VAULT_COLLATERAL_SEED, vault.toBuffer()]);
  const vaultKey = Array.isArray(vault) ? vault[0] : vault;
  const vaultEscrowKey = Array.isArray(vaultEscrow) ? vaultEscrow[0] : vaultEscrow;
  const v = await program.account.vault.fetch(vaultKey);
  console.log("vault idle collateral:", (Number(BigInt(v.collateralAmount.toString())) / 1e9).toFixed(3),
    "deployed:", (Number(BigInt(v.deployedCollateral.toString())) / 1e9).toFixed(3),
    "normalizedDebt:", v.normalizedDebt.toString());
  const ata = getAssociatedTokenAddressSync(NATIVE_MINT, seedLp.publicKey, true, TOKEN_PROGRAM_ID);
  const builder = program.methods.withdrawCollateral(new anchor.BN(amountLamports.toString())).accounts({
    lp: seedLp.publicKey, vault: vaultKey, globalState, marketPool, collateralMint,
    lpCollateralAta: ata, vaultCollateralEscrow: vaultEscrowKey, collateralTokenProgram: TOKEN_PROGRAM_ID,
  });
  const tx = await builder.transaction();
  tx.instructions.unshift(require("@solana/web3.js").ComputeBudgetProgram.setComputeUnitLimit({ units: 400000 }));
  const sig = await L.sendAndConfirm(tx, [seedLp]);
  console.log("withdrawn:", sig);
  // unwrap WSOL -> SOL then send to admin
  const acc = await getAccount(conn, ata, undefined, TOKEN_PROGRAM_ID);
  const bal = BigInt(acc.amount.toString());
  console.log("lp wsol balance:", (Number(bal) / 1e9).toFixed(3));
  const tx2 = new Transaction().add(createCloseAccountInstruction(ata, seedLp.publicKey, seedLp.publicKey, [], TOKEN_PROGRAM_ID));
  await L.sendAndConfirm(tx2, [seedLp]);
  const lpBal = await conn.getBalance(seedLp.publicKey);
  const keep = 20_000_000; // leave 0.02 for future fees
  const sendAmt = lpBal - keep;
  if (sendAmt > 0) {
    const tx3 = new Transaction().add(SystemProgram.transfer({ fromPubkey: seedLp.publicKey, toPubkey: admin.publicKey, lamports: sendAmt }));
    await L.sendAndConfirm(tx3, [seedLp]);
    console.log("transferred to admin:", (sendAmt / 1e9).toFixed(3), "SOL");
  }
  console.log("admin balance now:", ((await conn.getBalance(admin.publicKey)) / 1e9).toFixed(3), "SOL");
}
main().catch((e) => { console.error("FAILED:", e.message || e); process.exit(1); });
