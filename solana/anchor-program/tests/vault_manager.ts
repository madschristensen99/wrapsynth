/**
 * WrapSynth VaultManager — Solana-native SPL-collateral integration suite.
 *
 * Covers initialize → market creation → vault collateral deposit → full mint →
 * co-LP bootstrap/request/fulfill/unwind → swap → burn settle/abort → endogenous
 * mint/liquidation gating → kick/open/bid liquidation → pending-return withdrawal.
 * Negative tests cover wrong signer/mint/request id, co-LP amount mismatch,
 * slippage, and healthy-vault kick rejection.
 *
 * Must run against a test-lifecycle build (short auction constants). Market
 * windows are explicitly short deployment parameters for localnet only.
 */
import * as anchor from "@coral-xyz/anchor";
import { Program, BN } from "@coral-xyz/anchor";
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  createAssociatedTokenAccountInstruction,
  createMint,
  getAccount,
  getAssociatedTokenAddressSync,
  getExtensionTypes,
  getMetadataPointerState,
  getMint,
  getTokenMetadata,
  ExtensionType,
  mintTo,
} from "@solana/spl-token";
import { assert } from "chai";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { keccak_256 } from "@noble/hashes/sha3";
import { Point } from "@noble/ed25519";

const idl = JSON.parse(
  fs.readFileSync(
    path.join(process.cwd(), "target/idl/wrapsynth_vault_manager.json"),
    "utf8"
  )
);

const GLOBAL_STATE_SEED = Buffer.from("global_state");
const VAULT_SEED = Buffer.from("vault");
const WSXMR_MINT_SEED = Buffer.from("wsxmr_mint");
const MINT_REQUEST_SEED = Buffer.from("mint_request");
const BURN_REQUEST_SEED = Buffer.from("burn_request");
const PENDING_RETURNS_SEED = Buffer.from("pending_returns");
const VAULT_COLLATERAL_SEED = Buffer.from("vault_collateral");
const PROGRAM_COLLATERAL_SEED = Buffer.from("program_collateral");
const AUCTION_SEED = Buffer.from("auction");
const AUCTION_BOND_SEED = Buffer.from("auction_bond");
const MARKET_POOL_SEED = Buffer.from("market_pool");
const MARKET_COLLATERAL_VAULT_SEED = Buffer.from("market_collateral_vault");
const MARKET_WSXMR_VAULT_SEED = Buffer.from("market_wsxmr_vault");
const CO_LP_REQUEST_ESCROW_SEED = Buffer.from("co_lp_request_escrow");
const CO_LP_POSITION_SEED = Buffer.from("co_lp_position");
const CO_LP_REQUEST_SEED = Buffer.from("co_lp_request");
const VAULT_ALLOWLIST_SEED = Buffer.from("vault_allowlist");

const WSXMR_UNIT = 100_000_000n;
const COLLATERAL_UNIT = 1_000_000_000n;
const MIN_THRESHOLD = 15_000_000_000n; // 15 SOL per wsXMR (matches production MIN_THRESHOLD_COLLATERAL)
const XMR_TO_WSXMR_DIVISOR = 10_000n;
const MINT_FEE_BPS = 100n;
const BURN_REWARD_BPS = 50n;
const BPS_DENOMINATOR = 10_000n;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const findPda = (seeds: Buffer[], pid: PublicKey) =>
  PublicKey.findProgramAddressSync(seeds, pid);
const newRequestNonce = () =>
  BigInt("0x" + crypto.randomBytes(8).toString("hex"));

async function chainNow(conn: anchor.web3.Connection): Promise<number> {
  const slot = await conn.getSlot("confirmed");
  const t = await conn.getBlockTime(slot);
  return t ?? Math.floor(Date.now() / 1000);
}

async function waitChainTime(
  conn: anchor.web3.Connection,
  targetUnix: number,
  timeoutMs = 240_000
): Promise<void> {
  const start = Date.now();
  for (;;) {
    const now = await chainNow(conn);
    if (now >= targetUnix) return;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`chain time ${now} did not reach ${targetUnix}`);
    }
    await sleep(500);
  }
}

function le64(v: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
}
function mintRequestId(
  initiator: PublicKey,
  vault: PublicKey,
  xmrAmount: bigint,
  commitment: Buffer,
  nonce: bigint
): Buffer {
  return Buffer.from(
    keccak_256(
      Buffer.concat([
        initiator.toBuffer(),
        vault.toBuffer(),
        le64(xmrAmount),
        commitment,
        le64(nonce),
      ])
    )
  );
}
function burnRequestId(
  user: PublicKey,
  vault: PublicKey,
  amount: bigint,
  nonce: bigint
): Buffer {
  return Buffer.from(
    keccak_256(
      Buffer.concat([
        user.toBuffer(),
        vault.toBuffer(),
        le64(amount),
        le64(nonce),
      ])
    )
  );
}
function colpRequestId(
  user: PublicKey,
  vault: PublicKey,
  wsxmr: bigint,
  minCollateral: bigint,
  deadline: bigint,
  nonce: bigint
): Buffer {
  const d = Buffer.alloc(8);
  d.writeBigInt64LE(BigInt(deadline));
  return Buffer.from(
    keccak_256(
      Buffer.concat([
        user.toBuffer(),
        vault.toBuffer(),
        le64(wsxmr),
        le64(minCollateral),
        d,
        le64(nonce),
      ])
    )
  );
}

const ED25519_L = 2n ** 252n + 27742317777372353535851937790883648493n;
function leScalar(secret: Buffer): bigint {
  let s = 0n;
  for (let i = 0; i < 32; i++) s |= BigInt(secret[i]) << BigInt(i * 8);
  return s % ED25519_L;
}
function pubKey(secret: Buffer): Buffer {
  return Buffer.from(Point.BASE.multiply(leScalar(secret)).toRawBytes());
}
function commitment(secret: Buffer): Buffer {
  return Buffer.from(keccak_256(pubKey(secret)));
}
function makeSecret() {
  const secret = crypto.randomBytes(32);
  secret[31] &= 0x0f;
  return { secret, commitment: commitment(secret), pubKey: pubKey(secret) };
}

async function expectReject(promise: Promise<any>, needle?: string) {
  try {
    await promise;
  } catch (e: any) {
    const msg =
      (e.message ?? "") +
      JSON.stringify(e.logs ?? []) +
      JSON.stringify(e.error ?? {});
    if (needle)
      assert.include(msg, needle, `missing ${needle} in ${msg.slice(0, 500)}`);
    return e;
  }
  assert.fail("expected rejection");
}

describe("WrapSynth VaultManager — SPL collateral + endogenous market", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = new Program(idl as any, provider) as any;
  const programId: PublicKey = program.programId;
  const solEscrow = findPda([Buffer.from("sol_escrow")], programId);
  const conn = provider.connection;
  const admin = (provider.wallet as any).payer as Keypair;

  const lp = Keypair.generate();
  const lp2 = Keypair.generate();
  const lp3 = Keypair.generate();
  const lp4 = Keypair.generate();
  const user = Keypair.generate();
  const bidder = Keypair.generate();
  const keeper = Keypair.generate();

  const [globalState] = findPda([GLOBAL_STATE_SEED], programId);
  const [wsxmrMint] = findPda([WSXMR_MINT_SEED], programId);
  const [marketPool] = findPda([MARKET_POOL_SEED], programId);
  const [marketCollateralVault] = findPda(
    [MARKET_COLLATERAL_VAULT_SEED],
    programId
  );
  const [marketWsxmrVault] = findPda([MARKET_WSXMR_VAULT_SEED], programId);
  const [colpRequestEscrow] = findPda([CO_LP_REQUEST_ESCROW_SEED], programId);
  const [programData] = PublicKey.findProgramAddressSync(
    [programId.toBuffer()],
    new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111")
  );
  const [programCollateralVault] = findPda(
    [PROGRAM_COLLATERAL_SEED],
    programId
  );

  const vaultOf = (owner: PublicKey) =>
    findPda([VAULT_SEED, owner.toBuffer()], programId)[0];
  const vaultAllowlistOf = (owner: PublicKey) =>
    findPda([VAULT_ALLOWLIST_SEED, owner.toBuffer()], programId)[0];
  const vaultEscrowOf = (vault: PublicKey) =>
    findPda([VAULT_COLLATERAL_SEED, vault.toBuffer()], programId)[0];
  const pendingOf = (owner: PublicKey) =>
    findPda([PENDING_RETURNS_SEED, owner.toBuffer()], programId)[0];
  const auctionOf = (vault: PublicKey) =>
    findPda([AUCTION_SEED, vault.toBuffer()], programId)[0];
  const bondOf = (vault: PublicKey) =>
    findPda([AUCTION_BOND_SEED, vault.toBuffer()], programId)[0];
  const colpPositionOf = (
    vault: PublicKey,
    posUser: PublicKey,
    nonce: bigint
  ) =>
    findPda(
      [CO_LP_POSITION_SEED, vault.toBuffer(), posUser.toBuffer(), le64(nonce)],
      programId
    )[0];
  const colpRequestOf = (id: Buffer) =>
    findPda([CO_LP_REQUEST_SEED, user.publicKey.toBuffer(), id], programId)[0];

  const vault = vaultOf(lp.publicKey);
  const vault2 = vaultOf(lp2.publicKey);
  const vault3 = vaultOf(lp3.publicKey);
  const vault4 = vaultOf(lp4.publicKey);
  const vaultEscrow = vaultEscrowOf(vault);
  const vault2Escrow = vaultEscrowOf(vault2);
  const vault3Escrow = vaultEscrowOf(vault3);
  const vault4Escrow = vaultEscrowOf(vault4);

  let collateralMint: PublicKey;
  let wrongCollateralMint: PublicKey;
  const wsxmrAta = (owner: PublicKey) =>
    getAssociatedTokenAddressSync(
      wsxmrMint,
      owner,
      true,
      TOKEN_2022_PROGRAM_ID
    );
  const collateralAta = (mint: PublicKey, owner: PublicKey) =>
    getAssociatedTokenAddressSync(mint, owner, true, TOKEN_PROGRAM_ID);
  let lpWsxmrAta: PublicKey,
    lp2WsxmrAta: PublicKey,
    lp3WsxmrAta: PublicKey,
    lp4WsxmrAta: PublicKey,
    userWsxmrAta: PublicKey,
    bidderWsxmrAta: PublicKey;
  let lpCollAta: PublicKey,
    lp2CollAta: PublicKey,
    lp3CollAta: PublicKey,
    lp4CollAta: PublicKey,
    userCollAta: PublicKey,
    bidderCollAta: PublicKey,
    keeperCollAta: PublicKey,
    wrongCollAta: PublicKey;
  let userCoLpNonce = 0n;

  async function airdrop(k: PublicKey, sol = 5) {
    const sig = await conn.requestAirdrop(k, sol * 1_000_000_000);
    await conn.confirmTransaction(sig, "confirmed");
  }
  async function createWsxmrAta(owner: PublicKey) {
    const ata = wsxmrAta(owner);
    const tx = new anchor.web3.Transaction().add(
      createAssociatedTokenAccountInstruction(
        admin.publicKey,
        ata,
        owner,
        wsxmrMint,
        TOKEN_2022_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID
      )
    );
    await provider.sendAndConfirm(tx, [admin]);
    return ata;
  }
  async function createToken2022Ata(mint: PublicKey, owner: PublicKey) {
    const ata = getAssociatedTokenAddressSync(
      mint,
      owner,
      true,
      TOKEN_2022_PROGRAM_ID
    );
    const tx = new anchor.web3.Transaction().add(
      createAssociatedTokenAccountInstruction(
        admin.publicKey,
        ata,
        owner,
        mint,
        TOKEN_2022_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID
      )
    );
    await provider.sendAndConfirm(tx, [admin]);
    return ata;
  }
  async function createCollAta(mint: PublicKey, owner: PublicKey) {
    const ata = collateralAta(mint, owner);
    const tx = new anchor.web3.Transaction().add(
      createAssociatedTokenAccountInstruction(
        admin.publicKey,
        ata,
        owner,
        mint,
        TOKEN_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID
      )
    );
    await provider.sendAndConfirm(tx, [admin]);
    return ata;
  }
  function cu() {
    return ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 });
  }
  async function rpcWithCu(method: any, signers: Keypair[] = []) {
    const tx = await method.transaction();
    tx.instructions.unshift(cu());
    return provider.sendAndConfirm(tx, signers);
  }
  async function setCaps(globalCap: bigint, vaultCap: bigint) {
    const call = () =>
      program.methods
        .setBootstrapDebtCaps(new BN(globalCap.toString()), new BN(vaultCap.toString()))
        .accounts({ authority: admin.publicKey, globalState, marketPool })
        .signers([admin])
        .rpc();
    await call();
    const pool = await program.account.marketPool.fetch(marketPool);
    if (
      BigInt(pool.bootstrapDebtCap.toString()) === globalCap &&
      BigInt(pool.bootstrapVaultDebtCap.toString()) === vaultCap
    ) return;
    await waitChainTime(conn, Number(pool.bootstrapCapUpdateAfter.toString()));
    await call();
  }

  before(
    "fund actors, create collateral mints/ATAs, initialize protocol and market",
    async function () {
      this.timeout(120000);
      for (const k of [lp, lp2, lp3, lp4, user, bidder, keeper])
        await airdrop(k.publicKey);
      collateralMint = await createMint(
        conn,
        admin,
        admin.publicKey,
        null,
        9,
        undefined,
        undefined,
        TOKEN_PROGRAM_ID
      );
      wrongCollateralMint = await createMint(
        conn,
        admin,
        admin.publicKey,
        null,
        9,
        undefined,
        undefined,
        TOKEN_PROGRAM_ID
      );

      lpCollAta = await createCollAta(collateralMint, lp.publicKey);
      lp2CollAta = await createCollAta(collateralMint, lp2.publicKey);
      lp3CollAta = await createCollAta(collateralMint, lp3.publicKey);
      lp4CollAta = await createCollAta(collateralMint, lp4.publicKey);
      userCollAta = await createCollAta(collateralMint, user.publicKey);
      bidderCollAta = await createCollAta(collateralMint, bidder.publicKey);
      keeperCollAta = await createCollAta(collateralMint, keeper.publicKey);
      wrongCollAta = await createCollAta(wrongCollateralMint, lp.publicKey);
      await mintTo(
        conn,
        admin,
        collateralMint,
        lpCollAta,
        admin,
        20_000n * COLLATERAL_UNIT,
        [],
        undefined,
        TOKEN_PROGRAM_ID
      );
      await mintTo(
        conn,
        admin,
        collateralMint,
        lp2CollAta,
        admin,
        20_000n * COLLATERAL_UNIT,
        [],
        undefined,
        TOKEN_PROGRAM_ID
      );
      await mintTo(
        conn,
        admin,
        collateralMint,
        lp3CollAta,
        admin,
        20_000n * COLLATERAL_UNIT,
        [],
        undefined,
        TOKEN_PROGRAM_ID
      );
      await mintTo(
        conn,
        admin,
        collateralMint,
        lp4CollAta,
        admin,
        1_000n * COLLATERAL_UNIT,
        [],
        undefined,
        TOKEN_PROGRAM_ID
      );
      await mintTo(
        conn,
        admin,
        collateralMint,
        userCollAta,
        admin,
        100_000n * COLLATERAL_UNIT,
        [],
        undefined,
        TOKEN_PROGRAM_ID
      );
      await mintTo(
        conn,
        admin,
        collateralMint,
        bidderCollAta,
        admin,
        5_000n * COLLATERAL_UNIT,
        [],
        undefined,
        TOKEN_PROGRAM_ID
      );
      await mintTo(
        conn,
        admin,
        collateralMint,
        keeperCollAta,
        admin,
        // The endogenous kick test bonds against vault1's post-cure backing
        // (~40k collateral after the static-path cure overdeposit), so the
        // keeper must cover a ~800 bond on top of every earlier kick.
        5_000n * COLLATERAL_UNIT,
        [],
        undefined,
        TOKEN_PROGRAM_ID
      );

      await program.methods
        .initialize()
        .accounts({
          authority: admin.publicKey,
          globalState,
          wsxmrMint,
          collateralMint,
          programCollateralVault,
          solEscrow,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
          programData,
          systemProgram: SystemProgram.programId,
          rent: SYSVAR_RENT_PUBKEY,
        })
        .rpc();

      const wsxmrMintInfo = await getMint(conn, wsxmrMint, undefined, TOKEN_2022_PROGRAM_ID);
      assert.equal(wsxmrMintInfo.decimals, 8);
      assert.equal(wsxmrMintInfo.mintAuthority?.toBase58(), globalState.toBase58());
      assert.deepEqual(getExtensionTypes(wsxmrMintInfo.tlvData), [
        ExtensionType.MetadataPointer,
        ExtensionType.TokenMetadata,
      ]);
      const metadataPointer = getMetadataPointerState(wsxmrMintInfo);
      assert.equal(metadataPointer?.authority?.toBase58(), globalState.toBase58());
      assert.equal(metadataPointer?.metadataAddress?.toBase58(), wsxmrMint.toBase58());
      const tokenMetadata = await getTokenMetadata(conn, wsxmrMint, undefined, TOKEN_2022_PROGRAM_ID);
      assert.equal(tokenMetadata?.name, "Wrapsynth Monero");
      assert.equal(tokenMetadata?.symbol, "wsXMR");
      assert.equal(tokenMetadata?.uri, "https://wrapsynth.com/wsxmr-metadata.json");
      assert.equal(tokenMetadata?.mint.toBase58(), wsxmrMint.toBase58());
      assert.equal(tokenMetadata?.updateAuthority?.toBase58(), globalState.toBase58());

      await rpcWithCu(
        program.methods
          .initializeMarket(15, 20, 25, new BN(20_000_000), new BN(20_000_000))
          .accounts({
            authority: admin.publicKey,
            globalState,
            marketPool,
            collateralMint,
            wsxmrMint,
            marketCollateralVault,
            marketWsxmrVault,
            colpRequestEscrow,
            collateralTokenProgram: TOKEN_PROGRAM_ID,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
          }),
        [admin]
      );

      await setCaps(1_000n * WSXMR_UNIT, 100n * WSXMR_UNIT);
      for (const kp of [lp, lp2, lp3, lp4]) {
        await program.methods
          .setVaultAllowlist(kp.publicKey, true)
          .accounts({
            authority: admin.publicKey,
            globalState,
            vaultAllowlistEntry: vaultAllowlistOf(kp.publicKey),
            systemProgram: SystemProgram.programId,
          })
          .signers([admin])
          .rpc();
      }

      lpWsxmrAta = await createWsxmrAta(lp.publicKey);
      lp2WsxmrAta = await createWsxmrAta(lp2.publicKey);
      lp3WsxmrAta = await createWsxmrAta(lp3.publicKey);
      lp4WsxmrAta = await createWsxmrAta(lp4.publicKey);
      userWsxmrAta = await createWsxmrAta(user.publicKey);
      bidderWsxmrAta = await createWsxmrAta(bidder.publicKey);

      for (const kp of [lp, lp2, user, bidder]) {
        await program.methods
          .initializePendingReturns()
          .accounts({
            owner: kp.publicKey,
            pendingReturns: pendingOf(kp.publicKey),
            systemProgram: SystemProgram.programId,
          })
          .signers([kp])
          .rpc();
      }
    }
  );

  it("creates a vault, rejects wrong mint, and deposits SPL collateral", async () => {
    const userVault = vaultOf(user.publicKey);
    const userVaultEscrow = vaultEscrowOf(userVault);
    await expectReject(
      program.methods
        .createVault()
        .accounts({
          lp: user.publicKey,
          vault: userVault,
          globalState,
          vaultAllowlistEntry: null,
          collateralMint,
          vaultCollateralEscrow: userVaultEscrow,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([user])
        .rpc(),
      "VaultNotAllowlisted"
    );

    await expectReject(
      program.methods
        .createVault()
        .accounts({
          lp: lp.publicKey,
          vault,
          globalState,
          vaultAllowlistEntry: vaultAllowlistOf(lp.publicKey),
          collateralMint: wrongCollateralMint,
          vaultCollateralEscrow: vaultEscrow,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([lp])
        .rpc(),
      "InvalidCollateralAccount"
    );

    await program.methods
      .createVault()
      .accounts({
        lp: lp.publicKey,
        vault,
        globalState,
        vaultAllowlistEntry: vaultAllowlistOf(lp.publicKey),
        collateralMint,
        vaultCollateralEscrow: vaultEscrow,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([lp])
      .rpc();

    await program.methods
      .setVaultMarketMetrics(Number(MINT_FEE_BPS), Number(BURN_REWARD_BPS))
      .accounts({ lp: lp.publicKey, vault })
      .signers([lp])
      .rpc();
    const feeCfg = await program.account.vault.fetch(vault);
    assert.equal(feeCfg.mintFeeBps, Number(MINT_FEE_BPS));
    assert.equal(feeCfg.burnRewardBps, Number(BURN_REWARD_BPS));

    await expectReject(
      program.methods
        .depositCollateral(new BN(1000))
        .accounts({
          kickerPendingReturns: null,
    programCollateralPool: null,
          lp: lp.publicKey,
          vault,
          globalState,
          marketPool,
          collateralMint,
          lpCollateralAta: wrongCollAta,
          vaultCollateralEscrow: vaultEscrow,
          auction: null,
          bondEscrow: null,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
        })
        .signers([lp])
        .rpc(),
      "InvalidCollateralAccount"
    );

    await program.methods
      .depositCollateral(new BN((10_000n * COLLATERAL_UNIT).toString()))
      .accounts({
        kickerPendingReturns: null,
    programCollateralPool: null,
        lp: lp.publicKey,
        vault,
        globalState,
        marketPool,
        collateralMint,
        lpCollateralAta: lpCollAta,
        vaultCollateralEscrow: vaultEscrow,
        auction: null,
        bondEscrow: null,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
      })
      .signers([lp])
      .rpc();
    const v = await program.account.vault.fetch(vault);
    assert.equal(
      v.collateralAmount.toString(),
      (10_000n * COLLATERAL_UNIT).toString()
    );
  });

  it("deactivates and reactivates an empty vault without recreating its PDA", async () => {
    const tempLp = Keypair.generate();
    await airdrop(tempLp.publicKey, 1);
    await program.methods
      .setVaultAllowlist(tempLp.publicKey, true)
      .accounts({
        authority: admin.publicKey,
        globalState,
        vaultAllowlistEntry: vaultAllowlistOf(tempLp.publicKey),
        systemProgram: SystemProgram.programId,
      })
      .signers([admin])
      .rpc();

    const tempVault = vaultOf(tempLp.publicKey);
    const tempEscrow = vaultEscrowOf(tempVault);
    await program.methods
      .createVault()
      .accounts({
        lp: tempLp.publicKey,
        vault: tempVault,
        globalState,
        vaultAllowlistEntry: vaultAllowlistOf(tempLp.publicKey),
        collateralMint,
        vaultCollateralEscrow: tempEscrow,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([tempLp])
      .rpc();

    await program.methods
      .deactivateVault()
      .accounts({ lp: tempLp.publicKey, vault: tempVault, globalState })
      .signers([tempLp])
      .rpc();
    let tempState = await program.account.vault.fetch(tempVault);
    assert.isFalse(tempState.active, "deactivation must mark the vault inactive");

    await program.methods
      .reactivateVault()
      .accounts({
        lp: tempLp.publicKey,
        vault: tempVault,
        globalState,
        vaultAllowlistEntry: vaultAllowlistOf(tempLp.publicKey),
      })
      .signers([tempLp])
      .rpc();
    tempState = await program.account.vault.fetch(tempVault);
    assert.isTrue(tempState.active, "reactivation must reuse and reopen the same vault PDA");
  });

  const mint1 = {
    xmr: (10n * 10_000n * WSXMR_UNIT) / WSXMR_UNIT,
    wsxmr: 10n * WSXMR_UNIT,
  };
  let mintReq1: Buffer;
  const userSecret1 = makeSecret();
  const lpSecret1 = makeSecret();

  async function prepareMintThroughReveal(
    vaultPk: PublicKey,
    lpKp: Keypair,
    initiator: Keypair,
    recipient: Keypair,
    wsxmrAmount: bigint,
    nonce: bigint,
    secret = makeSecret(),
    lpSec = makeSecret()
  ) {
    const xmrAmount = wsxmrAmount * XMR_TO_WSXMR_DIVISOR;
    const id = mintRequestId(
      initiator.publicKey,
      vaultPk,
      xmrAmount,
      secret.commitment,
      nonce
    );
    const [req] = findPda([MINT_REQUEST_SEED, initiator.publicKey.toBuffer(), id], programId);
    await rpcWithCu(
      program.methods
        .initiateMint(
          new BN(xmrAmount.toString()),
          Array.from(secret.commitment),
          Array.from(secret.pubKey),
          Array.from(id)
        , 1000, new BN("18446744073709551615"))
        .accounts({
          initiator: initiator.publicKey,
          recipient: recipient.publicKey,
          vault: vaultPk,
          globalState,
          marketPool,
          mintRequest: req,
          griefingEscrow: solEscrow,
          initiatorPendingReturns: pendingOf(initiator.publicKey),
          systemProgram: SystemProgram.programId,
        }),
      [initiator]
    );
    await program.methods
      .provideLpKey(
        Array.from(lpSec.pubKey),
        Array.from(lpSec.pubKey),
        Array.from(lpSec.commitment)
      )
      .accounts({
        lp: lpKp.publicKey,
        vault: vaultPk,
        globalState,
        marketPool,
        mintRequest: req,
      })
      .signers([lpKp])
      .rpc();
    await program.methods
      .setMintReady()
      .accounts({
        lp: lpKp.publicKey,
        vault: vaultPk,
        globalState,
        marketPool,
        mintRequest: req,
      })
      .signers([lpKp])
      .rpc();
    await program.methods
      .revealSecret(Array.from(secret.secret))
      .accounts({ caller: initiator.publicKey, mintRequest: req })
      .signers([initiator])
      .rpc();
    return { id, req, secret, lpSec };
  }

  async function runMint(
    vaultPk: PublicKey,
    lpKp: Keypair,
    initiator: Keypair,
    recipient: Keypair,
    wsxmrAmount: bigint,
    nonce: bigint,
    secret = makeSecret(),
    lpSec = makeSecret()
  ) {
    const xmrAmount = wsxmrAmount * XMR_TO_WSXMR_DIVISOR;
    const id = mintRequestId(
      initiator.publicKey,
      vaultPk,
      xmrAmount,
      secret.commitment,
      nonce
    );
    const [req] = findPda([MINT_REQUEST_SEED, initiator.publicKey.toBuffer(), id], programId);
    await rpcWithCu(
      program.methods
        .initiateMint(
          new BN(xmrAmount.toString()),
          Array.from(secret.commitment),
          Array.from(secret.pubKey),
          Array.from(id)
        , 1000, new BN("18446744073709551615"))
        .accounts({
          initiator: initiator.publicKey,
          recipient: recipient.publicKey,
          vault: vaultPk,
          globalState,
          marketPool,
          mintRequest: req,
          griefingEscrow: solEscrow,
          initiatorPendingReturns: pendingOf(initiator.publicKey),
          systemProgram: SystemProgram.programId,
        }),
      [initiator]
    );
    await program.methods
      .provideLpKey(
        Array.from(lpSec.pubKey),
        Array.from(lpSec.pubKey),
        Array.from(lpSec.commitment)
      )
      .accounts({
        lp: lpKp.publicKey,
        vault: vaultPk,
        globalState,
        marketPool,
        mintRequest: req,
      })
      .signers([lpKp])
      .rpc();
    await program.methods
      .setMintReady()
      .accounts({
        lp: lpKp.publicKey,
        vault: vaultPk,
        globalState,
        marketPool,
        mintRequest: req,
      })
      .signers([lpKp])
      .rpc();
    await program.methods
      .revealSecret(Array.from(secret.secret))
      .accounts({ caller: initiator.publicKey, mintRequest: req })
      .signers([initiator])
      .rpc();
    await rpcWithCu(
      program.methods.finalizeMint().accounts({
        caller: initiator.publicKey,
        vault: vaultPk,
        globalState,
        marketPool,
        mintRequest: req,
        wsxmrMint,
        recipientWsxmrAta: wsxmrAta(recipient.publicKey),
        lpWsxmrAta: wsxmrAta(lpKp.publicKey),
        pendingReturns: pendingOf(initiator.publicKey),
        collateralMint,
        vaultCollateralEscrow: vaultEscrowOf(vaultPk),
        collateralEscrow: programCollateralVault,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }),
      [initiator]
    );
    return { id, req, secret, lpSec };
  }

  it("runs the full mint lifecycle with a unique client-chosen request id", async function () {
    this.timeout(90000);
    const nonce =
      newRequestNonce();
    const lpWsxmrBefore = (
      await getAccount(conn, lpWsxmrAta, undefined, TOKEN_2022_PROGRAM_ID)
    ).amount;
    const mintedGross = 5n * WSXMR_UNIT;
    const expectedMintFee = (mintedGross * MINT_FEE_BPS) / BPS_DENOMINATOR;
    const expectedMintNet = mintedGross - expectedMintFee;
    const completedMint = await runMint(
      vault,
      lp,
      user,
      user,
      mintedGross,
      nonce,
      userSecret1,
      lpSecret1
    );
    mintReq1 = completedMint.id;
    const bal = await getAccount(
      conn,
      userWsxmrAta,
      undefined,
      TOKEN_2022_PROGRAM_ID
    );
    assert.equal(
      bal.amount.toString(),
      expectedMintNet.toString(),
      "user must receive exactly gross mint minus the configured LP mint fee"
    );
    const lpBal = await getAccount(
      conn,
      lpWsxmrAta,
      undefined,
      TOKEN_2022_PROGRAM_ID
    );
    assert.equal(
      (lpBal.amount - lpWsxmrBefore).toString(),
      expectedMintFee.toString(),
      "LP must receive exactly the configured mint fee"
    );

    // Critical-1 regression (Fourfold audit): terminal mint request accounts
    // are PERMANENT — close instructions no longer exist, so the request PDA
    // can never be reinitialized and LP secret reuse is impossible. The
    // account doubles as persistent Monero recovery evidence for the user.
    assert.notExists(
      (program.methods as Record<string, unknown>)["closeMintRequest"],
      "close_mint_request must not exist in the program interface"
    );
    assert.isNotNull(
      await conn.getAccountInfo(completedMint.req),
      "terminal mint request must persist as a permanent nullifier"
    );
  });

  it("regression H1/M2: rejects unbound LP keys and enforces user slippage bounds", async function () {
    this.timeout(90000);
    const nonce =
      newRequestNonce();
    const sec = makeSecret();
    const lpSec = makeSecret();
    const wsxmrAmount = WSXMR_UNIT / 10n;
    const xmrAmount = wsxmrAmount * XMR_TO_WSXMR_DIVISOR;
    const id = mintRequestId(
      user.publicKey,
      vault,
      xmrAmount,
      sec.commitment,
      nonce
    );
    const [req] = findPda([MINT_REQUEST_SEED, user.publicKey.toBuffer(), id], programId);

    // M2: a max fee below the vault's configured mint fee must revert before
    // any state is created — the user cannot be frontrun into worse terms.
    await expectReject(
      program.methods
        .initiateMint(
          new BN(xmrAmount.toString()),
          Array.from(sec.commitment),
          Array.from(sec.pubKey),
          Array.from(id)
        , 0, new BN("0"))
        .accounts({
          initiator: user.publicKey,
          recipient: user.publicKey,
          vault,
          globalState,
          marketPool,
          mintRequest: req,
          griefingEscrow: solEscrow,
          initiatorPendingReturns: pendingOf(user.publicKey),
          systemProgram: SystemProgram.programId,
        })
        .signers([user])
        .rpc(),
      "SlippageExceeded"
    );

    // Well-formed initiation with generous-but-explicit bounds succeeds.
    await program.methods
      .initiateMint(
        new BN(xmrAmount.toString()),
        Array.from(sec.commitment),
        Array.from(sec.pubKey),
        Array.from(id)
      , 1000, new BN("18446744073709551615"))
      .accounts({
        initiator: user.publicKey,
        recipient: user.publicKey,
        vault,
        globalState,
        marketPool,
        mintRequest: req,
        griefingEscrow: solEscrow,
        initiatorPendingReturns: pendingOf(user.publicKey),
        systemProgram: SystemProgram.programId,
      })
      .signers([user])
      .rpc();

    // H1: a commitment that is not keccak(lp_public_spend_key) must revert —
    // otherwise the LP can abandon with an unrelated secret and strand the XMR.
    const wrongCommitment = crypto.randomBytes(32);
    await expectReject(
      program.methods
        .provideLpKey(
          Array.from(lpSec.pubKey),
          Array.from(lpSec.pubKey),
          Array.from(wrongCommitment)
        )
        .accounts({
          lp: lp.publicKey,
          vault,
          globalState,
          marketPool,
          mintRequest: req,
        })
        .signers([lp])
        .rpc(),
      "InvalidCommitment"
    );

    // H1/L7: a view key different from the spend key must revert — the deposit
    // scheme assumes they are the same key.
    const otherSec = makeSecret();
    await expectReject(
      program.methods
        .provideLpKey(
          Array.from(lpSec.pubKey),
          Array.from(otherSec.pubKey),
          Array.from(lpSec.commitment)
        )
        .accounts({
          lp: lp.publicKey,
          vault,
          globalState,
          marketPool,
          mintRequest: req,
        })
        .signers([lp])
        .rpc(),
      "InvalidCommitment"
    );

    // Correctly bound keys are accepted, and the mint completes normally —
    // the binding does not break the honest path.
    await program.methods
      .provideLpKey(
        Array.from(lpSec.pubKey),
        Array.from(lpSec.pubKey),
        Array.from(lpSec.commitment)
      )
      .accounts({
        lp: lp.publicKey,
        vault,
        globalState,
        marketPool,
        mintRequest: req,
      })
      .signers([lp])
      .rpc();
    await program.methods
      .setMintReady()
      .accounts({
        lp: lp.publicKey,
        vault,
        globalState,
        marketPool,
        mintRequest: req,
      })
      .signers([lp])
      .rpc();
    await program.methods
      .revealSecret(Array.from(sec.secret))
      .accounts({ caller: user.publicKey, mintRequest: req })
      .signers([user])
      .rpc();
    await rpcWithCu(
      program.methods.finalizeMint().accounts({
        caller: user.publicKey,
        vault,
        globalState,
        marketPool,
        mintRequest: req,
        wsxmrMint,
        recipientWsxmrAta: wsxmrAta(user.publicKey),
        lpWsxmrAta: wsxmrAta(lp.publicKey),
        pendingReturns: pendingOf(user.publicKey),
        collateralMint,
        vaultCollateralEscrow: vaultEscrowOf(vault),
        collateralEscrow: programCollateralVault,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }),
      [user]
    );
  });

  it("enforces authority transfer governance", async function () {
    await expectReject(
      program.methods
        .setVaultAllowlistEnabled(true)
        .accounts({ authority: keeper.publicKey, globalState })
        .signers([keeper])
        .rpc(),
      "OnlyDeployer"
    );

    // Two-step authority transfer: a proposal alone changes nothing, only the
    // proposed key can accept, and the old authority loses power at acceptance.
    await program.methods
      .transferAuthority(keeper.publicKey)
      .accounts({ authority: admin.publicKey, globalState })
      .rpc();
    let gs = await program.account.globalState.fetch(globalState);
    assert.equal(gs.authority.toString(), admin.publicKey.toString());
    assert.equal(gs.pendingAuthority.toString(), keeper.publicKey.toString());
    await expectReject(
      program.methods
        .setVaultAllowlistEnabled(true)
        .accounts({ authority: keeper.publicKey, globalState })
        .signers([keeper])
        .rpc(),
      "OnlyDeployer"
    );
    await program.methods
      .acceptAuthority()
      .accounts({ newAuthority: keeper.publicKey, globalState })
      .signers([keeper])
      .rpc();
    gs = await program.account.globalState.fetch(globalState);
    assert.equal(gs.authority.toString(), keeper.publicKey.toString());
    await expectReject(
      program.methods
        .setVaultAllowlistEnabled(true)
        .accounts({ authority: admin.publicKey, globalState })
        .rpc(),
      "OnlyDeployer"
    );
    await program.methods
      .transferAuthority(admin.publicKey)
      .accounts({ authority: keeper.publicKey, globalState })
      .signers([keeper])
      .rpc();
    await program.methods
      .acceptAuthority()
      .accounts({ newAuthority: admin.publicKey, globalState })
      .signers([admin])
      .rpc();
    gs = await program.account.globalState.fetch(globalState);
    assert.equal(gs.authority.toString(), admin.publicKey.toString());
    assert.equal(gs.pendingAuthority.toString(), PublicKey.default.toString());
  });

  it("enforces the bootstrap debt cap while the endogenous oracle is inactive", async function () {
    const poolBefore = await program.account.marketPool.fetch(marketPool);
    const globalBefore = await program.account.globalState.fetch(globalState);
    const exposure = BigInt(globalBefore.totalDebt?.toString?.() ?? globalBefore.globalTotalDebt.toString())
      + BigInt(poolBefore.pendingMintDebt.toString());
    const tightCap = exposure + WSXMR_UNIT;
    await setCaps(tightCap, 100n * WSXMR_UNIT);

    const secret = makeSecret();
    const mintAmount = 2n * WSXMR_UNIT;
    const xmrAmount = mintAmount * XMR_TO_WSXMR_DIVISOR;
    const nonce = newRequestNonce();
    const id = mintRequestId(user.publicKey, vault, xmrAmount, secret.commitment, nonce);
    const [req] = findPda([MINT_REQUEST_SEED, user.publicKey.toBuffer(), id], programId);
    await expectReject(
      program.methods
        .initiateMint(
          new BN(xmrAmount.toString()),
          Array.from(secret.commitment),
          Array.from(secret.pubKey),
          Array.from(id)
        , 1000, new BN("18446744073709551615"))
        .accounts({
          initiator: user.publicKey,
          recipient: user.publicKey,
          vault,
          globalState,
          marketPool,
          mintRequest: req,
          griefingEscrow: solEscrow,
          initiatorPendingReturns: pendingOf(user.publicKey),
          systemProgram: SystemProgram.programId,
        })
        .signers([user])
        .rpc(),
      "BootstrapDebtCapExceeded"
    );

    await setCaps(1_000n * WSXMR_UNIT, WSXMR_UNIT);
    await expectReject(
      program.methods
        .initiateMint(
          new BN(xmrAmount.toString()),
          Array.from(secret.commitment),
          Array.from(secret.pubKey),
          Array.from(id)
        , 1000, new BN("18446744073709551615"))
        .accounts({
          initiator: user.publicKey,
          recipient: user.publicKey,
          vault,
          globalState,
          marketPool,
          mintRequest: req,
          griefingEscrow: solEscrow,
          initiatorPendingReturns: pendingOf(user.publicKey),
          systemProgram: SystemProgram.programId,
        })
        .signers([user])
        .rpc(),
      "BootstrapDebtCapExceeded"
    );

    await setCaps(1_000n * WSXMR_UNIT, 100n * WSXMR_UNIT);
  });

  it("bootstraps LP co-LP, fulfills an on-chain user request, swaps, and keeps external liquidity active", async function () {
    this.timeout(120000);
    // Four independent vaults contribute protocol co-LP. The activation floor is
    // 20m shares and one vault is capped at 18m (90%), so activation is
    // deliberately impossible without multiple vaults plus external credit.
    // The floor also stays below post-liquidation liquidity: the vault3 unwind
    // in the resolve/backstop test drops total shares to ~28m, and the
    // endogenous kick test depends on the oracle surviving that unwind.
    // Amounts keep the bootstrap price at 500 collateral per wsXMR (raw
    // collateral/wsXMR ratio 5000:1) while staying far below that cap.
    const { createTransferInstruction } = await import("@solana/spl-token");
    const transferTx = new anchor.web3.Transaction();
    for (const [ata, amount] of [
      [lpWsxmrAta, 66_000n],
      [lp2WsxmrAta, 132_000n],
      [lp3WsxmrAta, 132_000n],
      [lp4WsxmrAta, 132_000n],
    ] as [PublicKey, bigint][]) {
      transferTx.add(
        createTransferInstruction(
          userWsxmrAta,
          ata,
          user.publicKey,
          amount,
          [],
          TOKEN_2022_PROGRAM_ID
        )
      );
    }
    await provider.sendAndConfirm(transferTx, [user]);

    // Create/fund the three auxiliary vaults used to satisfy the concentration cap.
    for (const [kp, v, escrow, collAta] of [
      [lp2, vault2, vault2Escrow, lp2CollAta],
      [lp3, vault3, vault3Escrow, lp3CollAta],
      [lp4, vault4, vault4Escrow, lp4CollAta],
    ] as [Keypair, PublicKey, PublicKey, PublicKey][]) {
      await program.methods
        .createVault()
        .accounts({
          lp: kp.publicKey,
          vault: v,
          globalState,
          vaultAllowlistEntry: vaultAllowlistOf(kp.publicKey),
          collateralMint,
          vaultCollateralEscrow: escrow,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([kp])
        .rpc();
      await program.methods
        .depositCollateral(new BN((30n * COLLATERAL_UNIT).toString()))
        .accounts({
          kickerPendingReturns: null,
    programCollateralPool: null,
          lp: kp.publicKey,
          vault: v,
          globalState,
          marketPool,
          collateralMint,
          lpCollateralAta: collAta,
          vaultCollateralEscrow: escrow,
          auction: null,
          bondEscrow: null,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
        })
        .signers([kp])
        .rpc();
    }

    const openDirect = async (
      kp: Keypair,
      v: PublicKey,
      escrow: PublicKey,
      wsAta: PublicKey,
      w: bigint,
      c: bigint
    ) => {
      const n =
        newRequestNonce();
      await rpcWithCu(
        program.methods
          .userOpenCoLp(
            new BN(w.toString()),
            new BN(c.toString()),
            new BN(n.toString())
          )
          .accounts({
            lp: kp.publicKey,
            vault: v,
            globalState,
            marketPool,
            coLpPosition: colpPositionOf(v, kp.publicKey, n),
            collateralMint,
            wsxmrMint,
            vaultCollateralEscrow: escrow,
            marketCollateralVault,
            marketWsxmrVault,
            lpWsxmrAta: wsAta,
            collateralTokenProgram: TOKEN_PROGRAM_ID,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
          }),
        [kp]
      );
      return n;
    };

    // Main vault intentionally opens only a half-size position; the user request
    // below fills the other half without crossing the per-vault concentration cap.
    const bootNonce = await openDirect(
      lp,
      vault,
      vaultEscrow,
      lpWsxmrAta,
      66_000n,
      330_000_000n
    );
    void bootNonce;
    await openDirect(
      lp2,
      vault2,
      vault2Escrow,
      lp2WsxmrAta,
      132_000n,
      660_000_000n
    );
    await openDirect(
      lp3,
      vault3,
      vault3Escrow,
      lp3WsxmrAta,
      132_000n,
      660_000_000n
    );
    await openDirect(
      lp4,
      vault4,
      vault4Escrow,
      lp4WsxmrAta,
      132_000n,
      660_000_000n
    );

    // H2 anti-sandwich maturity gate: user fulfillment is strict and fails
    // closed until the short TWAP window is fully elapsed with continuous
    // two-sided liquidity. The local market uses a 15s short window, so let the
    // bootstrap liquidity age before requesting fulfillment.
    await sleep(17_000);

    // Third-party request escrows wsXMR on-chain; LP fulfills at exact current proportion.
    let nonce =
      newRequestNonce();
    const reqWsxmr = 66_000n; // half-size, matching the main vault bootstrap
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 120);
    const minColl = 1n;
    const rid = colpRequestId(
      user.publicKey,
      vault,
      reqWsxmr,
      minColl,
      deadline,
      nonce
    );
    const reqPda = colpRequestOf(rid);
    // M4: the position nonce is the first u64 of the client-chosen request id,
    // not the unrelated randomness used to grind/generate that id.
    const colpPositionNonce = rid.readBigUInt64LE(0);
    await program.methods
      .requestCoLp(
        new BN(reqWsxmr.toString()),
        new BN(minColl.toString()),
        new BN(deadline.toString()),
        Array.from(rid)
      )
      .accounts({
        user: user.publicKey,
        vault,
        globalState,
        marketPool,
        coLpRequest: reqPda,
        wsxmrMint,
        userWsxmrAta,
        colpRequestEscrow,
        marketCollateralVault,
        marketWsxmrVault,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([user])
      .rpc();

    const pool = await program.account.marketPool.fetch(marketPool);
    const exactColl =
      (reqWsxmr * BigInt(pool.collateralReserve.toString()) +
        BigInt(pool.wsxmrReserve.toString()) -
        1n) /
      BigInt(pool.wsxmrReserve.toString());
    await expectReject(
      program.methods
        .fulfillCoLp(new BN((exactColl + 1n).toString()))
        .accounts({
          lp: lp.publicKey,
          vault,
          globalState,
          marketPool,
          coLpRequest: reqPda,
          coLpPosition: colpPositionOf(vault, user.publicKey, colpPositionNonce),
          collateralMint,
          wsxmrMint,
          vaultCollateralEscrow: vaultEscrow,
          marketCollateralVault,
          marketWsxmrVault,
          colpRequestEscrow,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([lp])
        .rpc(),
      "CoLPAmountMismatch"
    );

    await rpcWithCu(
      program.methods.fulfillCoLp(new BN(exactColl.toString())).accounts({
        lp: lp.publicKey,
        vault,
        globalState,
        marketPool,
        coLpRequest: reqPda,
        coLpPosition: colpPositionOf(vault, user.publicKey, colpPositionNonce),
        collateralMint,
        wsxmrMint,
        vaultCollateralEscrow: vaultEscrow,
        marketCollateralVault,
        marketWsxmrVault,
        colpRequestEscrow,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }),
      [lp]
    );

    userCoLpNonce = colpPositionNonce;

    // Small wsXMR→collateral swap; a zero min-out manipulation/slippage check must reject.
    await expectReject(
      program.methods
        .swap(false, new BN(100_000), new BN(999_999_999))
        .accounts({
          user: user.publicKey,
          globalState,
          marketPool,
          collateralMint,
          wsxmrMint,
          marketCollateralVault,
          marketWsxmrVault,
          userCollateralAta: userCollAta,
          userWsxmrAta,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .signers([user])
        .rpc(),
      "SlippageExceeded"
    );
    await rpcWithCu(
      program.methods.swap(false, new BN(100_000), new BN(1)).accounts({
        user: user.publicKey,
        globalState,
        marketPool,
        collateralMint,
        wsxmrMint,
        marketCollateralVault,
        marketWsxmrVault,
        userCollateralAta: userCollAta,
        userWsxmrAta,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
      }),
      [user]
    );

    // The position deliberately stays open: its discounted shares are the
    // external liquidity credit required for endogenous oracle activation.
  });

  it("rejects Tier 0 account substitution, spoofed reconciliation, and co-LP withdrawal drain", async function () {
    this.timeout(120000);

    // A attacker-controlled Token-2022 mint must never satisfy wsXMR burn/repay paths.
    const fakeWsxmrMint = await createMint(
      conn,
      admin,
      admin.publicKey,
      null,
      8,
      undefined,
      undefined,
      TOKEN_2022_PROGRAM_ID
    );
    const fakeUserWsxmrAta = await createToken2022Ata(
      fakeWsxmrMint,
      user.publicKey
    );
    const fakeLpWsxmrAta = await createToken2022Ata(
      fakeWsxmrMint,
      lp.publicKey
    );

    let nonce =
      newRequestNonce();
    const burnAmount = WSXMR_UNIT / 10n;
    const burnId = burnRequestId(user.publicKey, vault, burnAmount, nonce);
    const [fakeBurnReq] = findPda([BURN_REQUEST_SEED, user.publicKey.toBuffer(), burnId], programId);
    const burnSec = makeSecret();
    await expectReject(
      program.methods
        .requestBurn(
          new BN(burnAmount.toString()),
          Array.from(burnSec.commitment),
          Array.from(burnSec.pubKey),
          Array.from(burnSec.pubKey),
          Array.from(burnId)
        , 0)
        .accounts({
          user: user.publicKey,
          vault,
          globalState,
          marketPool,
          burnRequest: fakeBurnReq,
          userPendingReturns: pendingOf(user.publicKey),
          wsxmrMint: fakeWsxmrMint,
          userWsxmrAta: fakeUserWsxmrAta,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([user])
        .rpc(),
      "InvalidWsxmrAccount"
    );

    await expectReject(
      program.methods
        .repayDebt(new BN(1))
        .accounts({
          kickerPendingReturns: null,
    programCollateralPool: null,
          lp: lp.publicKey,
          vault,
          globalState,
          marketPool,
          wsxmrMint: fakeWsxmrMint,
          lpWsxmrAta: fakeLpWsxmrAta,
          auction: null,
          bondEscrow: null,
          vaultCollateralEscrow: null,
          collateralMint: null,
          collateralTokenProgram: null,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .signers([lp])
        .rpc(),
      "InvalidWsxmrAccount"
    );

    // Prepare a real mint through secret revelation, then prove permissionless
    // finalization/cancellation cannot substitute token accounts or vault PDAs.
    nonce =
      newRequestNonce();
    const prepared = await prepareMintThroughReveal(
      vault,
      lp,
      user,
      user,
      WSXMR_UNIT / 4n,
      nonce
    );
    const finalizeAccounts = (
      recipientAta: PublicKey,
      lpAta: PublicKey
    ) => ({
      caller: keeper.publicKey,
      vault,
      globalState,
      marketPool,
      mintRequest: prepared.req,
      wsxmrMint,
      recipientWsxmrAta: recipientAta,
      lpWsxmrAta: lpAta,
      pendingReturns: pendingOf(user.publicKey),
      collateralMint,
      vaultCollateralEscrow: vaultEscrow,
      collateralEscrow: programCollateralVault,
      collateralTokenProgram: TOKEN_PROGRAM_ID,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    });
    await expectReject(
      program.methods
        .finalizeMint()
        .accounts(finalizeAccounts(lp2WsxmrAta, lpWsxmrAta))
        .signers([keeper])
        .rpc(),
      "Unauthorized"
    );
    await expectReject(
      program.methods
        .finalizeMint()
        .accounts(finalizeAccounts(userWsxmrAta, userWsxmrAta))
        .signers([keeper])
        .rpc(),
      "Unauthorized"
    );

    const cancelAccounts = {
      caller: keeper.publicKey,
      vault: vault2,
      globalState,
      marketPool,
      mintRequest: prepared.req,
      initiatorReturns: pendingOf(user.publicKey),
      wsxmrMint,
      recipientWsxmrAta: userWsxmrAta,
      lpWsxmrAta: lp2WsxmrAta,
      collateralMint,
      vaultCollateralEscrow: vault2Escrow,
      collateralEscrow: programCollateralVault,
      collateralTokenProgram: TOKEN_PROGRAM_ID,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    };
    await expectReject(
      program.methods
        .cancelMint()
        .accounts(cancelAccounts)
        .signers([keeper])
        .rpc(),
      "InvalidMintRequest"
    );
    await expectReject(
      program.methods
        .sweepUnclaimedExpiredMint()
        .accounts({
          caller: keeper.publicKey,
          vault: vault2,
          globalState,
          mintRequest: prepared.req,
          initiatorReturns: pendingOf(user.publicKey),
          collateralMint,
          vaultCollateralEscrow: vault2Escrow,
          collateralEscrow: programCollateralVault,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([keeper])
        .rpc(),
      "InvalidMintRequest"
    );

    // The negative attempts must be atomic; the canonical finalize still succeeds.
    await rpcWithCu(
      program.methods
        .finalizeMint()
        .accounts(finalizeAccounts(userWsxmrAta, lpWsxmrAta)),
      [keeper]
    );

    // R2 regression: with deployed co-LP shares open, the LP cannot drain all
    // idle collateral and hide behind face-value/user-shifted pool inventory.
    const vaultState = await program.account.vault.fetch(vault);
    const freeIdle =
      BigInt(vaultState.collateralAmount.toString()) -
      BigInt(vaultState.lockedCollateral.toString());
    assert.isTrue(freeIdle > 0n);
    assert.isTrue(BigInt(vaultState.deployedCollateral.toString()) > 0n);
    await expectReject(
      program.methods
        .withdrawCollateral(new BN(freeIdle.toString()))
        .accounts({
          lp: lp.publicKey,
          vault,
          globalState,
          marketPool,
          collateralMint,
          lpCollateralAta: lpCollAta,
          vaultCollateralEscrow: vaultEscrow,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
        })
        .signers([lp])
        .rpc(),
      "InsufficientCollateral"
    );

    // reconcile_global_debt is authority-only and every supplied account must be
    // a unique canonical program-owned Vault PDA.
    await expectReject(
      program.methods
        .reconcileGlobalDebt()
        .accounts({ authority: keeper.publicKey, globalState })
        .signers([keeper])
        .rpc(),
      "OnlyDeployer"
    );
    await expectReject(
      program.methods
        .reconcileGlobalDebt()
        .accounts({ authority: admin.publicKey, globalState })
        .rpc(),
      "InvalidValue"
    );
    const allVaults = await program.account.vault.all();
    const asRemaining = (rows: any[]) =>
      rows.map((v: any) => ({
        pubkey: v.publicKey,
        isWritable: false,
        isSigner: false,
      }));
    const spoofedRemaining = asRemaining(allVaults);
    spoofedRemaining[0] = { pubkey: marketPool, isWritable: false, isSigner: false };
    await expectReject(
      program.methods
        .reconcileGlobalDebt()
        .accounts({ authority: admin.publicKey, globalState })
        .remainingAccounts(spoofedRemaining)
        .rpc(),
      "VaultDoesNotExist"
    );
    const duplicateRemaining = asRemaining(allVaults);
    duplicateRemaining[1] = duplicateRemaining[0];
    await expectReject(
      program.methods
        .reconcileGlobalDebt()
        .accounts({ authority: admin.publicKey, globalState })
        .remainingAccounts(duplicateRemaining)
        .rpc(),
      "InvalidValue"
    );

    await program.methods
      .reconcileGlobalDebt()
      .accounts({ authority: admin.publicKey, globalState })
      .remainingAccounts(
        allVaults.map((v: any) => ({
          pubkey: v.publicKey,
          isWritable: false,
          isSigner: false,
        }))
      )
      .rpc();
    const gs = await program.account.globalState.fetch(globalState);
    const debtIndex = BigInt(gs.globalDebtIndex.toString());
    const expectedDebt = allVaults.reduce(
      (sum: bigint, v: any) =>
        sum +
        (BigInt(v.account.normalizedDebt.toString()) * debtIndex) /
          1_000_000_000_000_000_000n,
      0n
    );
    assert.equal(gs.globalTotalDebt.toString(), expectedDebt.toString());
  });

  it("settles a burn reward path and aborts an unproposed burn after timeout", async function () {
    this.timeout(100000);
    // Burn 0.5 wsXMR. Deadline defaults to 30s in test-lifecycle vault config.
    let nonce =
      newRequestNonce();
    const amount = 50_000_000n;
    const pendingCollateralBeforeBurn = BigInt(
      (
        await program.account.pendingReturns.fetch(pendingOf(user.publicKey))
      ).collateralAmount.toString()
    );
    const sec = makeSecret();
    const lpSec = makeSecret();
    const id = burnRequestId(user.publicKey, vault, amount, nonce);
    const [burnReq] = findPda([BURN_REQUEST_SEED, user.publicKey.toBuffer(), id], programId);
    await program.methods
      .requestBurn(
        new BN(amount.toString()),
        Array.from(sec.commitment),
        Array.from(sec.pubKey),
        Array.from(sec.pubKey),
        Array.from(id)
      , 0)
      .accounts({
        user: user.publicKey,
        vault,
        globalState,
        marketPool,
        burnRequest: burnReq,
        userPendingReturns: pendingOf(user.publicKey),
        wsxmrMint,
        userWsxmrAta,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([user])
      .rpc();
    await program.methods
      .proposeHash(
        Array.from(lpSec.commitment),
        Array.from(lpSec.pubKey)
      )
      .accounts({ lp: lp.publicKey, vault, burnRequest: burnReq, globalState })
      .signers([lp])
      .rpc();
    await program.methods
      .confirmMoneroLock()
      .accounts({ user: user.publicKey, burnRequest: burnReq, globalState })
      .signers([user])
      .rpc();
    await program.methods
      .finalizeBurn(Array.from(lpSec.secret))
      .accounts({
        caller: keeper.publicKey,
        vaultLp: lp.publicKey,
        vault,
        globalState,
        burnRequest: burnReq,
        userPendingReturns: pendingOf(user.publicKey),
        collateralMint,
        vaultCollateralEscrow: vaultEscrow,
        collateralEscrow: programCollateralVault,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([keeper])
      .rpc();
    const burnAcct = await program.account.burnRequest.fetch(burnReq);
    const thresholdAtRequest = BigInt(burnAcct.thresholdAtRequest.toString());
    const parCollateral = (amount * thresholdAtRequest) / WSXMR_UNIT;
    const expectedBurnReward =
      (parCollateral * BURN_REWARD_BPS) / BPS_DENOMINATOR;
    assert.isTrue(
      expectedBurnReward > 0n,
      "test burn must produce a nonzero reward under the configured fee settings"
    );
    assert.equal(
      burnAcct.rewardCollateral.toString(),
      expectedBurnReward.toString(),
      "locked burn reward must match the configured burn reward bps"
    );
    const pr = await program.account.pendingReturns.fetch(
      pendingOf(user.publicKey)
    );
    assert.equal(
      (BigInt(pr.collateralAmount.toString()) - pendingCollateralBeforeBurn).toString(),
      expectedBurnReward.toString(),
      "settled burn reward must be credited exactly to user pending returns"
    );

    // Second burn is never proposed; after the 30s request deadline abort re-mints wsXMR.
    nonce =
      newRequestNonce();
    const id2 = burnRequestId(user.publicKey, vault, amount, nonce);
    const [burnReq2] = findPda([BURN_REQUEST_SEED, user.publicKey.toBuffer(), id2], programId);
    await program.methods
      .requestBurn(
        new BN(amount.toString()),
        Array.from(sec.commitment),
        Array.from(sec.pubKey),
        Array.from(sec.pubKey),
        Array.from(id2)
      , 0)
      .accounts({
        user: user.publicKey,
        vault,
        globalState,
        marketPool,
        burnRequest: burnReq2,
        userPendingReturns: pendingOf(user.publicKey),
        wsxmrMint,
        userWsxmrAta,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([user])
      .rpc();
    const brBeforeAbort = await program.account.burnRequest.fetch(burnReq2);
    await waitChainTime(conn, Number(brBeforeAbort.deadline.toString()) + 1);
    await program.methods
      .abortBurn()
      .accounts({
        caller: user.publicKey,
        vault,
        globalState,
        burnRequest: burnReq2,
        userPendingReturns: pendingOf(user.publicKey),
        wsxmrMint,
        userWsxmrAta,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([user])
      .rpc();
    const br = await program.account.burnRequest.fetch(burnReq2);
    assert.equal(
      br.status.cancelled !== undefined || br.status.canceled !== undefined,
      true
    );
  });

  it("covers burn slash/decline/force-settle recovery and the expired-ready griefing claim", async function () {
    this.timeout(600000);
    const BURN_FINALIZE_GRACE = 10; // test-lifecycle constants.rs
    const amount = 50_000_000n; // 0.5 wsXMR

    // Ensure the user holds enough wsXMR and the vault enough debt: fresh mint.
    const preNonce =
      newRequestNonce();
    await runMint(vault, lp, user, user, 2n * WSXMR_UNIT, preNonce);

    const nextNonce = async () =>
      newRequestNonce();
    const requestBurn = async () => {
      const sec = makeSecret();
      const nonce = await nextNonce();
      const id = burnRequestId(user.publicKey, vault, amount, nonce);
      const [req] = findPda([BURN_REQUEST_SEED, user.publicKey.toBuffer(), id], programId);
      await program.methods
        .requestBurn(
          new BN(amount.toString()),
          Array.from(sec.commitment),
          Array.from(sec.pubKey),
          Array.from(sec.pubKey),
          Array.from(id)
        , 0)
        .accounts({
          user: user.publicKey,
          vault,
          globalState,
          marketPool,
          burnRequest: req,
          userPendingReturns: pendingOf(user.publicKey),
          wsxmrMint,
          userWsxmrAta,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([user])
        .rpc();
      return { sec, req };
    };
    const proposeConfirm = async (req: PublicKey) => {
      const lpSec = makeSecret();
      await program.methods
        .proposeHash(
          Array.from(lpSec.commitment),
          Array.from(lpSec.pubKey)
        )
        .accounts({ lp: lp.publicKey, vault, burnRequest: req, globalState })
        .signers([lp])
        .rpc();
      await program.methods
        .confirmMoneroLock()
        .accounts({ user: user.publicKey, burnRequest: req, globalState })
        .signers([user])
        .rpc();
      return lpSec;
    };
    const pendingCollateral = async () =>
      BigInt((await program.account.pendingReturns.fetch(pendingOf(user.publicKey))).collateralAmount.toString());

    // ── 1. Slash path: LP never reveals, user claims par with user_secret ──
    {
      const { sec, req } = await requestBurn();
      await proposeConfirm(req);
      const before = await pendingCollateral();
      const br = await program.account.burnRequest.fetch(req);
      const deadline = Number(br.deadline.toString());
      await waitChainTime(conn, deadline + BURN_FINALIZE_GRACE + 2);
      await program.methods
        .claimSlashedCollateral(Array.from(sec.secret))
        .accounts({
          user: user.publicKey,
          vaultLp: lp.publicKey,
          vault,
          globalState,
          burnRequest: req,
          userPendingReturns: pendingOf(user.publicKey),
          collateralMint,
          vaultCollateralEscrow: vaultEscrow,
          collateralEscrow: programCollateralVault,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([user])
        .rpc();
      const after = await program.account.burnRequest.fetch(req);
      assert.isTrue(after.status.slashed !== undefined, "burn must be slashed");
      // H3 regression: the user secret must be persisted on-chain so the LP can
      // sweep the shared XMR back — previously it was verified and discarded.
      assert.equal(
        Buffer.from(after.userSecret as number[]).toString("hex"),
        Buffer.from(sec.secret).toString("hex"),
        "user_secret must be stored on-chain for LP sweep-back"
      );
      // Payout is exactly par (locks are now sized at 1.3x par, so par is always
      // fully backed) — never the old idle-share-collapsed fraction.
      const par = (amount * BigInt(after.thresholdAtRequest.toString())) / WSXMR_UNIT;
      const credited = (await pendingCollateral()) - before;
      assert.equal(credited.toString(), par.toString(), "slash must pay full par");
    }

    // ── 2. Decline path: LP abandons proposal, user reclaims with secret ──
    {
      const { sec, req } = await requestBurn();
      await proposeConfirm(req);
      // hmm — abandon applies to PROPOSED burns; this one is confirmed. Use a fresh one.
      void sec;
      void req;
    }
    {
      const { sec, req } = await requestBurn();
      const lpSec = makeSecret();
      await program.methods
        .proposeHash(
          Array.from(lpSec.commitment),
          Array.from(lpSec.pubKey)
        )
        .accounts({ lp: lp.publicKey, vault, burnRequest: req, globalState })
        .signers([lp])
        .rpc();
      const brBeforeAbandon = await program.account.burnRequest.fetch(req);
      await waitChainTime(conn, Number(brBeforeAbandon.deadline.toString()) + 11);
      await program.methods
        .abandonProposedBurn()
        .accounts({
          caller: lp.publicKey,
          vault,
          globalState,
          burnRequest: req,
          systemProgram: SystemProgram.programId,
        })
        .signers([lp])
        .rpc();
      const balBefore = (await getAccount(conn, userWsxmrAta, undefined, TOKEN_2022_PROGRAM_ID)).amount;
      await program.methods
        .resolveDeclinedProposal(Array.from(sec.secret))
        .accounts({
          caller: user.publicKey,
          vault,
          globalState,
          burnRequest: req,
          userPendingReturns: pendingOf(user.publicKey),
          wsxmrMint,
          userWsxmrAta,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([user])
        .rpc();
      const after = await program.account.burnRequest.fetch(req);
      assert.equal(
        Buffer.from(after.userSecret as number[]).toString("hex"),
        Buffer.from(sec.secret).toString("hex"),
        "decline resolution must store user_secret on-chain"
      );
      const balAfter = (await getAccount(conn, userWsxmrAta, undefined, TOKEN_2022_PROGRAM_ID)).amount;
      assert.equal(
        (balAfter - balBefore).toString(),
        amount.toString(),
        "declined proposal must re-mint the user's wsXMR"
      );
    }

    // ── 3. Force-settle: unproposed burn pays par collateral after deadline ──
    {
      const { req } = await requestBurn();
      const before = await pendingCollateral();
      const br = await program.account.burnRequest.fetch(req);
      const deadline = Number(br.deadline.toString());
      const debtBefore = BigInt((await program.account.vault.fetch(vault)).normalizedDebt.toString());
      await waitChainTime(conn, deadline + 2);
      await program.methods
        .forceSettleBurn()
        .accounts({
          caller: user.publicKey,
          vault,
          globalState,
          burnRequest: req,
          userPendingReturns: pendingOf(user.publicKey),
          collateralMint,
          vaultCollateralEscrow: vaultEscrow,
          collateralEscrow: programCollateralVault,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([user])
        .rpc();
      const after = await program.account.burnRequest.fetch(req);
      const par = (amount * BigInt(after.thresholdAtRequest.toString())) / WSXMR_UNIT;
      assert.equal(((await pendingCollateral()) - before).toString(), par.toString(),
        "force settle must pay full par collateral");
      const debtAfter = BigInt((await program.account.vault.fetch(vault)).normalizedDebt.toString());
      assert.isTrue(debtAfter < debtBefore, "force settle must reduce vault debt");
    }

    // ── 4. Expired-ready mint: LP claims griefing deposit with lp_secret ──
    {
      const nonce = await nextNonce();
      const secret = makeSecret();
      const lpSec = makeSecret();
      const minted = WSXMR_UNIT; // 1 wsXMR
      const xmrAmount = minted * XMR_TO_WSXMR_DIVISOR;
      const id = mintRequestId(user.publicKey, vault, xmrAmount, secret.commitment, nonce);
      const [req] = findPda([MINT_REQUEST_SEED, user.publicKey.toBuffer(), id], programId);
      await program.methods
        .initiateMint(
          new BN(xmrAmount.toString()),
          Array.from(secret.commitment),
          Array.from(secret.pubKey),
          Array.from(id)
        , 1000, new BN("18446744073709551615"))
        .accounts({
          initiator: user.publicKey,
          recipient: user.publicKey,
          vault,
          globalState,
          marketPool,
          mintRequest: req,
          griefingEscrow: solEscrow,
          initiatorPendingReturns: pendingOf(user.publicKey),
          systemProgram: SystemProgram.programId,
        })
        .signers([user])
        .rpc();
      await program.methods
        .provideLpKey(Array.from(lpSec.pubKey), Array.from(lpSec.pubKey), Array.from(lpSec.commitment))
        .accounts({ lp: lp.publicKey, vault, globalState, marketPool, mintRequest: req })
        .signers([lp])
        .rpc();
      await program.methods
        .setMintReady()
        .accounts({ lp: lp.publicKey, vault, globalState, marketPool, mintRequest: req })
        .signers([lp])
        .rpc();
      // User never reveals. Wait out the mint timeout, then cancel → ExpiredReady.
      const mr = await program.account.mintRequest.fetch(req);
      const timeout = Number(mr.timeout.toString());
      await waitChainTime(conn, timeout + 4);
      await program.methods
        .cancelMint()
        .accounts({
          caller: keeper.publicKey,
          vault,
          globalState,
          marketPool,
          mintRequest: req,
          initiatorReturns: pendingOf(user.publicKey),
          wsxmrMint,
          recipientWsxmrAta: userWsxmrAta,
          lpWsxmrAta,
          collateralMint,
          vaultCollateralEscrow: vaultEscrow,
          collateralEscrow: programCollateralVault,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([keeper])
        .rpc();
      const expired = await program.account.mintRequest.fetch(req);
      assert.isTrue(expired.status.expiredReady !== undefined, "mint must be expiredReady");
      // LP claims inside the claim window — this is the C3 defense the LP
      // server now automates. The par lock must NOT go to the user.
      await program.methods
        .claimGriefingDeposit(Array.from(lpSec.secret))
        .accounts({
          lp: lp.publicKey,
          vault,
          globalState,
          mintRequest: req,
          systemProgram: SystemProgram.programId,
        })
        .signers([lp])
        .rpc();
      const done = await program.account.mintRequest.fetch(req);
      assert.isTrue(done.status.cancelled !== undefined, "claimed mint must be terminal");
    }
  });

  it("covers permissionless burn exits, AMM settlement, secret-race grace, and dead-LP mint refunds", async function () {
    this.timeout(600000);
    const CHOICE = 10;
    const FINALIZE_GRACE = 10;
    const RACE_GRACE = 2;
    const SLASH_EXPIRY = 60;

    // Keep every test burn above the debt/50 minimum and make that minimum
    // meaningfully larger than the 0.01 wsXMR protocol floor.
    await runMint(vault, lp, user, user, 2n * WSXMR_UNIT, newRequestNonce());
    const actualDebt = async () => {
      const v = await program.account.vault.fetch(vault);
      const gs = await program.account.globalState.fetch(globalState);
      return BigInt(v.normalizedDebt.toString()) * BigInt(gs.globalDebtIndex.toString()) / 1_000_000_000_000_000_000n;
    };
    const minimumBurn = async () => {
      const share = (await actualDebt()) / 50n;
      return share > 1_000_000n ? share : 1_000_000n;
    };
    const burnAccounts = (req: PublicKey, userAta = userWsxmrAta) => ({
      user: user.publicKey,
      vault,
      globalState,
      marketPool,
      burnRequest: req,
      userPendingReturns: pendingOf(user.publicKey),
      wsxmrMint,
      userWsxmrAta: userAta,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    });
    const requestBurnFor = async (amount: bigint, keyOverride?: Buffer) => {
      const sec = makeSecret();
      const key = keyOverride || sec.pubKey;
      const commit = Buffer.from(keccak_256(key));
      const nonce = newRequestNonce();
      const id = burnRequestId(user.publicKey, vault, amount, nonce);
      const [req] = findPda([BURN_REQUEST_SEED, user.publicKey.toBuffer(), id], programId);
      const sig = await rpcWithCu(
        program.methods.requestBurn(
          new BN(amount.toString()), Array.from(commit), Array.from(key), Array.from(key), Array.from(id), 0,
        ).accounts(burnAccounts(req)),
        [user],
      );
      return { sec, req, sig };
    };
    const proposeOnly = async (req: PublicKey) => {
      const lpSec = makeSecret();
      await program.methods.proposeHash(Array.from(lpSec.commitment), Array.from(lpSec.pubKey))
        .accounts({ lp: lp.publicKey, vault, burnRequest: req, globalState })
        .signers([lp]).rpc();
      return lpSec;
    };
    const confirmBurn = async (req: PublicKey) => {
      await program.methods.confirmMoneroLock()
        .accounts({ user: user.publicKey, burnRequest: req, globalState })
        .signers([user]).rpc();
    };
    const pendingCollateral = async () =>
      BigInt((await program.account.pendingReturns.fetch(pendingOf(user.publicKey))).collateralAmount.toString());
    const computeUnits = async (sig: string) => {
      for (let i = 0; i < 8; i++) {
        const tx = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
        const units = (tx?.meta as any)?.computeUnitsConsumed;
        if (typeof units === "number") return units;
        await sleep(500);
      }
      throw new Error("compute units unavailable for " + sig);
    };

    // Invalid Monero/Ed25519 payout keys are rejected before a request can trap
    // the LP into missing its proposal deadline. One valid request below is the
    // positive control.
    const minBurn = await minimumBurn();
    assert.isAbove(Number(minBurn), 1_000_000, "test setup must make debt/50 exceed the floor");
    for (const bad of [
      Buffer.concat([Buffer.from([2]), Buffer.alloc(31)]),
      Buffer.alloc(32),
      Buffer.alloc(32, 0xff),
    ]) {
      const nonce = newRequestNonce();
      const id = burnRequestId(user.publicKey, vault, minBurn, nonce);
      const [req] = findPda([BURN_REQUEST_SEED, user.publicKey.toBuffer(), id], programId);
      const commit = Buffer.from(keccak_256(bad));
      await expectReject(
        program.methods.requestBurn(
          new BN(minBurn.toString()), Array.from(commit), Array.from(bad), Array.from(bad), Array.from(id), 0,
        ).accounts(burnAccounts(req)).signers([user]).rpc(),
        "InvalidCommitment",
      );
    }

    // Dust below max(protocol minimum, vault minimum, debt/50) is rejected.
    const dust = minBurn - 1n;
    {
      const nonce = newRequestNonce();
      const id = burnRequestId(user.publicKey, vault, dust, nonce);
      const [req] = findPda([BURN_REQUEST_SEED, user.publicKey.toBuffer(), id], programId);
      const sec = makeSecret();
      await expectReject(
        program.methods.requestBurn(
          new BN(dust.toString()), Array.from(sec.commitment), Array.from(sec.pubKey), Array.from(sec.pubKey), Array.from(id), 0,
        ).accounts(burnAccounts(req)).signers([user]).rpc(),
        "BelowMinimumBurn",
      );
    }

    // A third party cannot abort during the requester's choice window, but can
    // after it; the wsXMR still goes only to the requester.
    {
      const { req, sig } = await requestBurnFor(minBurn);
      const units = await computeUnits(sig);
      console.log(`      request_burn compute units: ${units}`);
      assert.isBelow(units, 400_000, "request_burn must fit the UI compute budget");
      const br = await program.account.burnRequest.fetch(req);
      const deadline = Number(br.deadline.toString());
      await waitChainTime(conn, deadline + 1);
      await expectReject(
        program.methods.abortBurn().accounts({
          caller: keeper.publicKey,
          vault,
          globalState,
          burnRequest: req,
          wsxmrMint,
          userWsxmrAta,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        }).signers([keeper]).rpc(),
        "Unauthorized",
      );
      await waitChainTime(conn, deadline + CHOICE + 1);
      const balBefore = (await getAccount(conn, userWsxmrAta, undefined, TOKEN_2022_PROGRAM_ID)).amount;
      await program.methods.abortBurn().accounts({
        caller: keeper.publicKey,
        vault,
        globalState,
        burnRequest: req,
        wsxmrMint,
        userWsxmrAta,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }).signers([keeper]).rpc();
      const balAfter = (await getAccount(conn, userWsxmrAta, undefined, TOKEN_2022_PROGRAM_ID)).amount;
      assert.equal((balAfter - balBefore).toString(), minBurn.toString(), "permissionless abort must refund the requester");
    }

    // While a proposal is in the user's choice window, even a secret-bearing
    // third party cannot pick the wsXMR refund for them.
    {
      const { sec, req } = await requestBurnFor(minBurn);
      await proposeOnly(req);
      const br = await program.account.burnRequest.fetch(req);
      await waitChainTime(conn, Number(br.deadline.toString()) + 1);
      await expectReject(
        program.methods.resolveDeclinedProposal(Array.from(sec.secret)).accounts({
          caller: keeper.publicKey,
          vault,
          globalState,
          burnRequest: req,
          wsxmrMint,
          userWsxmrAta,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        }).signers([keeper]).rpc(),
        "Unauthorized",
      );
      const balBefore = (await getAccount(conn, userWsxmrAta, undefined, TOKEN_2022_PROGRAM_ID)).amount;
      await program.methods.resolveDeclinedProposal(Array.from(sec.secret)).accounts({
        caller: user.publicKey,
        vault,
        globalState,
        burnRequest: req,
        wsxmrMint,
        userWsxmrAta,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }).signers([user]).rpc();
      const balAfter = (await getAccount(conn, userWsxmrAta, undefined, TOKEN_2022_PROGRAM_ID)).amount;
      assert.equal((balAfter - balBefore).toString(), minBurn.toString(), "user-chosen wsXMR refund must re-mint exactly");
    }

    // AMM-priced collateral settlement: the LP cannot abandon during the user's
    // choice window; the payout uses the saved pool price less 1%, capped by the
    // request-time threshold, and every other exit is then closed.
    {
      const highThreshold = 1_000n * COLLATERAL_UNIT; // 1000 SOL/wsXMR, below MAX_THRESHOLD
      await program.methods.setThreshold(new BN(highThreshold.toString()))
        .accounts({ lp: lp.publicKey, vault }).signers([lp]).rpc();
      const { sec, req } = await requestBurnFor(minBurn);
      await program.methods.setThreshold(new BN(MIN_THRESHOLD.toString()))
        .accounts({ lp: lp.publicKey, vault }).signers([lp]).rpc();
      await proposeOnly(req);
      const proposed = await program.account.burnRequest.fetch(req);
      const deadline = Number(proposed.deadline.toString());
      assert.notEqual(proposed.ammPriceAtRequest.toString(), "0", "mature test pool must provide a settlement price");
      await waitChainTime(conn, deadline + 1);
      await expectReject(
        program.methods.abandonProposedBurn().accounts({
          caller: lp.publicKey,
          vault,
          globalState,
          burnRequest: req,
          systemProgram: SystemProgram.programId,
        }).signers([lp]).rpc(),
        "DeadlineNotExpired",
      );
      const before = await pendingCollateral();
      const vaultBefore = await program.account.vault.fetch(vault);
      const sig = await rpcWithCu(
        program.methods.settleDeclinedAtMarket(Array.from(sec.secret)).accounts({
          user: user.publicKey,
          vault,
          globalState,
          burnRequest: req,
          marketPool,
          userPendingReturns: pendingOf(user.publicKey),
          collateralMint,
          vaultCollateralEscrow: vaultEscrow,
          collateralEscrow: programCollateralVault,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        }),
        [user],
      );
      const units = await computeUnits(sig);
      console.log(`      settle_declined_at_market compute units: ${units}`);
      assert.isBelow(units, 400_000, "settle_declined_at_market must fit the UI compute budget");
      const after = await program.account.burnRequest.fetch(req);
      const price = BigInt(after.ammPriceAtRequest.toString());
      const atMarket = ((minBurn * price / WSXMR_UNIT) * 9_900n) / 10_000n;
      const cap = minBurn * BigInt(after.thresholdAtRequest.toString()) / WSXMR_UNIT;
      const expected = atMarket < cap ? atMarket : cap;
      assert.equal(((await pendingCollateral()) - before).toString(), expected.toString(), "AMM settlement payout mismatch");
      assert.equal(Buffer.from(after.userSecret as number[]).toString("hex"), Buffer.from(sec.secret).toString("hex"));
      assert.isTrue(after.status.slashed !== undefined, "market settlement is terminal as Slashed");
      const vaultAfter = await program.account.vault.fetch(vault);
      assert.equal(
        BigInt(vaultAfter.activeBurnCount.toString()).toString(),
        (BigInt(vaultBefore.activeBurnCount.toString()) - 1n).toString(),
        "market settlement must release the burn slot",
      );
      await expectReject(
        program.methods.resolveDeclinedProposal(Array.from(sec.secret)).accounts({
          caller: user.publicKey,
          vault,
          globalState,
          burnRequest: req,
          wsxmrMint,
          userWsxmrAta,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        }).signers([user]).rpc(),
        "InvalidStatus",
      );
    }

    // When even the weakest AMM average is above the static par floor, the
    // collateral exit is capped at request-time par instead of paying the market
    // price. The local pool's bootstrap ratio is far above 15 SOL/wsXMR, while
    // the endogenous oracle is still authority-disabled in this part of the suite.
    {
      const capBurnAmount = await minimumBurn();
      const { sec, req } = await requestBurnFor(capBurnAmount);
      await proposeOnly(req);
      const proposedCap = await program.account.burnRequest.fetch(req);
      assert.isTrue(
        BigInt(proposedCap.ammPriceAtRequest.toString()) > BigInt(proposedCap.thresholdAtRequest.toString()),
        "test pool must be above the par floor for the cap regression",
      );
      await waitChainTime(conn, Number(proposedCap.deadline.toString()) + 1);
      const before = await pendingCollateral();
      await program.methods.settleDeclinedAtMarket(Array.from(sec.secret)).accounts({
        user: user.publicKey,
        vault,
        globalState,
        burnRequest: req,
        marketPool,
        userPendingReturns: pendingOf(user.publicKey),
        collateralMint,
        vaultCollateralEscrow: vaultEscrow,
        collateralEscrow: programCollateralVault,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }).signers([user]).rpc();
      const capped = await program.account.burnRequest.fetch(req);
      const expectedCap = capBurnAmount * BigInt(capped.thresholdAtRequest.toString()) / WSXMR_UNIT;
      assert.equal(((await pendingCollateral()) - before).toString(), expectedCap.toString(), "market settlement must be capped at par");
    }

    // Committed-but-unrevealed burns can be parked permissionlessly. One parked
    // claim remains collectible; the other expires back to the vault after the
    // test-lifecycle 60s claim expiry plus race grace.
    const parked: { sec: ReturnType<typeof makeSecret>; req: PublicKey; deadline: number; claim: bigint }[] = [];
    for (let i = 0; i < 2; i++) {
      const { sec, req } = await requestBurnFor(minBurn);
      await proposeOnly(req);
      await confirmBurn(req);
      const br = await program.account.burnRequest.fetch(req);
      parked.push({ sec, req, deadline: Number(br.deadline.toString()), claim: 0n });
    }
    const parkNotBefore = Math.max(...parked.map((p) => p.deadline)) + FINALIZE_GRACE + CHOICE;
    await waitChainTime(conn, parkNotBefore + 1);
    for (const p of parked) {
      const before = await program.account.vault.fetch(vault);
      await program.methods.parkExpiredCommit().accounts({
        caller: keeper.publicKey,
        vault,
        globalState,
        burnRequest: p.req,
      }).signers([keeper]).rpc();
      const after = await program.account.burnRequest.fetch(p.req);
      const vaultAfter = await program.account.vault.fetch(vault);
      assert.isTrue(after.status.slashed !== undefined, "parked commit becomes a slash claim");
      assert.equal(
        BigInt(vaultAfter.activeBurnCount.toString()).toString(),
        (BigInt(before.activeBurnCount.toString()) - 1n).toString(),
        "parking frees the burn slot",
      );
      p.claim = BigInt(after.auctionSlashClaim.toString());
      assert.isTrue(p.claim > 0n, "parking reserves the par claim");
    }

    // The first claim remains user-collectible after parking.
    {
      const before = await pendingCollateral();
      await program.methods.claimSlashedCollateral(Array.from(parked[0].sec.secret)).accounts({
        user: user.publicKey,
        vaultLp: lp.publicKey,
        vault,
        globalState,
        burnRequest: parked[0].req,
        userPendingReturns: pendingOf(user.publicKey),
        collateralMint,
        vaultCollateralEscrow: vaultEscrow,
        collateralEscrow: programCollateralVault,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }).signers([user]).rpc();
      assert.equal(((await pendingCollateral()) - before).toString(), parked[0].claim.toString(), "parked slash claim must pay par");
    }

    // The second claim cannot expire early, then expires permissionlessly and
    // later claims fail. Expiry is measured from the commit deadline.
    const expiryTarget = parked[1].deadline + SLASH_EXPIRY + RACE_GRACE;
    await expectReject(
      program.methods.expireSlashClaim().accounts({
        caller: keeper.publicKey,
        vault,
        globalState,
        burnRequest: parked[1].req,
      }).signers([keeper]).rpc(),
      "DeadlineNotExpired",
    );
    await waitChainTime(conn, expiryTarget + 1);
    const vaultBeforeExpire = await program.account.vault.fetch(vault);
    await program.methods.expireSlashClaim().accounts({
      caller: keeper.publicKey,
      vault,
      globalState,
      burnRequest: parked[1].req,
    }).signers([keeper]).rpc();
    const expiredClaim = await program.account.burnRequest.fetch(parked[1].req);
    const vaultAfterExpire = await program.account.vault.fetch(vault);
    assert.equal(expiredClaim.auctionSlashClaim.toString(), "0");
    assert.equal(
      (BigInt(vaultBeforeExpire.lockedCollateral.toString()) - BigInt(vaultAfterExpire.lockedCollateral.toString())).toString(),
      parked[1].claim.toString(),
      "expiry returns exactly the unclaimed reservation to the vault",
    );
    await expectReject(
      program.methods.claimSlashedCollateral(Array.from(parked[1].sec.secret)).accounts({
        user: user.publicKey,
        vaultLp: lp.publicKey,
        vault,
        globalState,
        burnRequest: parked[1].req,
        userPendingReturns: pendingOf(user.publicKey),
        collateralMint,
        vaultCollateralEscrow: vaultEscrow,
        collateralEscrow: programCollateralVault,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }).signers([user]).rpc(),
      "InvalidStatus",
    );

    // Ready-mint secret race: cancellation is closed inside the grace period and
    // a late user reveal can still finalize normally.
    {
      const amount = WSXMR_UNIT / 5n;
      const xmrAmount = amount * XMR_TO_WSXMR_DIVISOR;
      const sec = makeSecret();
      const lpSec = makeSecret();
      const nonce = newRequestNonce();
      const id = mintRequestId(user.publicKey, vault, xmrAmount, sec.commitment, nonce);
      const [req] = findPda([MINT_REQUEST_SEED, user.publicKey.toBuffer(), id], programId);
      await rpcWithCu(program.methods.initiateMint(
        new BN(xmrAmount.toString()), Array.from(sec.commitment), Array.from(sec.pubKey), Array.from(id), 1000, new BN("18446744073709551615"),
      ).accounts({
        initiator: user.publicKey,
        recipient: user.publicKey,
        vault,
        globalState,
        marketPool,
        mintRequest: req,
        griefingEscrow: solEscrow,
        initiatorPendingReturns: pendingOf(user.publicKey),
        systemProgram: SystemProgram.programId,
      }), [user]);
      await program.methods.provideLpKey(Array.from(lpSec.pubKey), Array.from(lpSec.pubKey), Array.from(lpSec.commitment))
        .accounts({ lp: lp.publicKey, vault, globalState, marketPool, mintRequest: req }).signers([lp]).rpc();
      await program.methods.setMintReady()
        .accounts({ lp: lp.publicKey, vault, globalState, marketPool, mintRequest: req }).signers([lp]).rpc();
      const mr = await program.account.mintRequest.fetch(req);
      await waitChainTime(conn, Number(mr.timeout.toString()));
      await expectReject(
        program.methods.cancelMint().accounts({
          caller: keeper.publicKey,
          vault,
          globalState,
          marketPool,
          mintRequest: req,
          initiatorReturns: pendingOf(user.publicKey),
          wsxmrMint,
          recipientWsxmrAta: userWsxmrAta,
          lpWsxmrAta,
          collateralMint,
          vaultCollateralEscrow: vaultEscrow,
          collateralEscrow: programCollateralVault,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        }).signers([keeper]).rpc(),
        "TimeoutNotReached",
      );
      await program.methods.revealSecret(Array.from(sec.secret))
        .accounts({ caller: user.publicKey, mintRequest: req }).signers([user]).rpc();
      await rpcWithCu(program.methods.finalizeMint().accounts({
        caller: user.publicKey,
        vault,
        globalState,
        marketPool,
        mintRequest: req,
        wsxmrMint,
        recipientWsxmrAta: userWsxmrAta,
        lpWsxmrAta,
        pendingReturns: pendingOf(user.publicKey),
        collateralMint,
        vaultCollateralEscrow: vaultEscrow,
        collateralEscrow: programCollateralVault,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }), [user]);
    }

    // Dead-LP mint refunds: keyCancelled -> reclaim_parked_deposit and
    // expiredReady -> sweep_unclaimed_expired_mint are both user-exercisable
    // only after the claim window plus the secret-race grace.
    const startDeadMint = async (makeReady: boolean) => {
      const amount = WSXMR_UNIT / 5n;
      const xmrAmount = amount * XMR_TO_WSXMR_DIVISOR;
      const sec = makeSecret();
      const lpSec = makeSecret();
      const nonce = newRequestNonce();
      const id = mintRequestId(user.publicKey, vault, xmrAmount, sec.commitment, nonce);
      const [req] = findPda([MINT_REQUEST_SEED, user.publicKey.toBuffer(), id], programId);
      await rpcWithCu(program.methods.initiateMint(
        new BN(xmrAmount.toString()), Array.from(sec.commitment), Array.from(sec.pubKey), Array.from(id), 1000, new BN("18446744073709551615"),
      ).accounts({
        initiator: user.publicKey,
        recipient: user.publicKey,
        vault,
        globalState,
        marketPool,
        mintRequest: req,
        griefingEscrow: solEscrow,
        initiatorPendingReturns: pendingOf(user.publicKey),
        systemProgram: SystemProgram.programId,
      }), [user]);
      await program.methods.provideLpKey(Array.from(lpSec.pubKey), Array.from(lpSec.pubKey), Array.from(lpSec.commitment))
        .accounts({ lp: lp.publicKey, vault, globalState, marketPool, mintRequest: req }).signers([lp]).rpc();
      if (makeReady) {
        await program.methods.setMintReady()
          .accounts({ lp: lp.publicKey, vault, globalState, marketPool, mintRequest: req }).signers([lp]).rpc();
      }
      return { req, lpSec };
    };
    const mintCancelAccounts = (req: PublicKey) => ({
      caller: user.publicKey,
      vault,
      globalState,
      marketPool,
      mintRequest: req,
      initiatorReturns: pendingOf(user.publicKey),
      wsxmrMint,
      recipientWsxmrAta: userWsxmrAta,
      lpWsxmrAta,
      collateralMint,
      vaultCollateralEscrow: vaultEscrow,
      collateralEscrow: programCollateralVault,
      collateralTokenProgram: TOKEN_PROGRAM_ID,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    });
    const mintRefundAccounts = (req: PublicKey) => ({
      caller: user.publicKey,
      vault,
      globalState,
      mintRequest: req,
      initiatorReturns: pendingOf(user.publicKey),
      collateralMint,
      vaultCollateralEscrow: vaultEscrow,
      collateralEscrow: programCollateralVault,
      collateralTokenProgram: TOKEN_PROGRAM_ID,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    });
    const deadKey = await startDeadMint(false);
    const deadReady = await startDeadMint(true);
    const keyInitial = await program.account.mintRequest.fetch(deadKey.req);
    await waitChainTime(conn, Number(keyInitial.timeout.toString()) + 1);
    await program.methods.cancelMint().accounts(mintCancelAccounts(deadKey.req)).signers([user]).rpc();
    // Check the key-cancelled refund immediately: by the time the separate
    // ready mint has waited out its long extension, the short LP claim window
    // for this first mint has legitimately expired.
    await expectReject(
      program.methods.reclaimParkedDeposit().accounts(mintRefundAccounts(deadKey.req)).signers([user]).rpc(),
      "TimeoutNotReached",
    );
    const readyInitial = await program.account.mintRequest.fetch(deadReady.req);
    await waitChainTime(conn, Number(readyInitial.timeout.toString()) + RACE_GRACE + 1);
    await program.methods.cancelMint().accounts(mintCancelAccounts(deadReady.req)).signers([user]).rpc();
    const keyCancelled = await program.account.mintRequest.fetch(deadKey.req);
    const expiredReady = await program.account.mintRequest.fetch(deadReady.req);
    assert.isTrue(keyCancelled.status.keyCancelled !== undefined);
    assert.isTrue(expiredReady.status.expiredReady !== undefined);
    await expectReject(
      program.methods.sweepUnclaimedExpiredMint().accounts(mintRefundAccounts(deadReady.req)).signers([user]).rpc(),
      "TimeoutNotReached",
    );
    const refundTarget = Math.max(
      Number(keyCancelled.timeout.toString()),
      Number(expiredReady.timeout.toString()),
    ) + RACE_GRACE + 1;
    await waitChainTime(conn, refundTarget);
    const beforeRefund = await pendingCollateral();
    const expectedRefund = BigInt(keyCancelled.lockedCollateral.toString()) + BigInt(expiredReady.lockedCollateral.toString());
    await program.methods.reclaimParkedDeposit().accounts(mintRefundAccounts(deadKey.req)).signers([user]).rpc();
    await program.methods.sweepUnclaimedExpiredMint().accounts(mintRefundAccounts(deadReady.req)).signers([user]).rpc();
    assert.equal(((await pendingCollateral()) - beforeRefund).toString(), expectedRefund.toString(), "dead-LP refunds must credit both locked collateral amounts");
    assert.isTrue((await program.account.mintRequest.fetch(deadKey.req)).status.cancelled !== undefined);
    assert.isTrue((await program.account.mintRequest.fetch(deadReady.req)).status.cancelled !== undefined);
  });

  it("regression H3/H2: a burner with no pre-existing PendingReturns can request and settle", async function () {
    this.timeout(120000);
    // Fresh holder who only ever bought/received wsXMR — no mint history, so
    // no PendingReturns PDA. Before the fix the settle paths all required the
    // account to exist while only the owner could create it, permanently
    // locking 1.3x par + reward in the vault.
    const burner2 = Keypair.generate();
    await airdrop(burner2.publicKey, 1);
    const b2ata = await createWsxmrAta(burner2.publicKey);
    const amount = 50_000_000n; // 0.5 wsXMR
    const { createTransferInstruction } = await import("@solana/spl-token");
    const fundTx = new anchor.web3.Transaction().add(
      createTransferInstruction(
        userWsxmrAta,
        b2ata,
        user.publicKey,
        amount,
        [],
        TOKEN_2022_PROGRAM_ID
      )
    );
    await provider.sendAndConfirm(fundTx, [user]);

    const prPda = pendingOf(burner2.publicKey);
    assert.isNull(
      await conn.getAccountInfo(prPda),
      "burner must start with no PendingReturns account"
    );

    const sec = makeSecret();
    const lpSec = makeSecret();
    const nonce =
      newRequestNonce();
    const id = burnRequestId(burner2.publicKey, vault, amount, nonce);
    const [burnReq] = findPda([BURN_REQUEST_SEED, burner2.publicKey.toBuffer(), id], programId);
    await program.methods
      .requestBurn(
        new BN(amount.toString()),
        Array.from(sec.commitment),
        Array.from(sec.pubKey),
        Array.from(sec.pubKey),
        Array.from(id)
      , 0)
      .accounts({
        user: burner2.publicKey,
        vault,
        globalState,
        marketPool,
        burnRequest: burnReq,
        userPendingReturns: prPda,
        wsxmrMint,
        userWsxmrAta: b2ata,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([burner2])
      .rpc();

    // H3: the same transaction must leave a correctly initialized account —
    // settlement can never again strand collateral behind a missing PDA.
    const pr = await program.account.pendingReturns.fetch(prPda);
    assert.equal(
      pr.owner.toBase58(),
      burner2.publicKey.toBase58(),
      "request_burn must initialize PendingReturns owner to the burner"
    );

    // Settle end-to-end: LP proposes, user confirms, keeper finalizes; the
    // reward must land in the freshly created account (H2/H3 payout path).
    await program.methods
      .proposeHash(
        Array.from(lpSec.commitment),
        Array.from(lpSec.pubKey)
      )
      .accounts({ lp: lp.publicKey, vault, burnRequest: burnReq, globalState })
      .signers([lp])
      .rpc();
    await program.methods
      .confirmMoneroLock()
      .accounts({ user: burner2.publicKey, burnRequest: burnReq, globalState })
      .signers([burner2])
      .rpc();
    await program.methods
      .finalizeBurn(Array.from(lpSec.secret))
      .accounts({
        caller: keeper.publicKey,
        vaultLp: lp.publicKey,
        vault,
        globalState,
        burnRequest: burnReq,
        userPendingReturns: prPda,
        collateralMint,
        vaultCollateralEscrow: vaultEscrow,
        collateralEscrow: programCollateralVault,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([keeper])
      .rpc();
    const prAfter = await program.account.pendingReturns.fetch(prPda);
    assert.isAbove(
      Number(prAfter.collateralAmount.toString()),
      0,
      "settled burn reward must be credited to the burner's PendingReturns"
    );

    // Critical-1 regression (Fourfold audit): completed burn accounts are
    // permanent. Rent stays locked; in exchange the PDA can never be
    // reinitialized with a reused LP secret, and the revealed-secret claim
    // evidence never disappears from chain state.
    assert.isNotNull(
      await conn.getAccountInfo(burnReq),
      "terminal burn request must persist as a permanent nullifier"
    );
  });

  it("C1 regression: burn+kick+redeem_par cannot drain a healthy vault atomically", async function () {
    this.timeout(180000);
    const v0 = await program.account.vault.fetch(vault);
    if (
      v0.kickActive ||
      v0.frozen ||
      BigInt(v0.normalizedDebt.toString()) === 0n
    ) {
      console.log("    skipping: vault not in a healthy live state");
      return;
    }
    // Mirror of the audit's poc-c1-healthy-vault-drain.patch: a single
    // transaction containing request_burn + kick + redeem_par. Pre-fix this
    // drained LP collateral at ~2x market because (a) burn locks counted
    // against backing while their debt stayed in kick obligations and (b)
    // redeem_par opened the instant kick_active was set. Post-fix the atomic
    // chain must fail as a whole — either at the coverage-gated kick
    // (pending_burn_debt is excluded from obligations, so burn locks cannot
    // make a healthy vault kickable) or at the grace-gated redemption — and
    // no state may change.
    const wsBefore = (
      await getAccount(conn, userWsxmrAta, undefined, TOKEN_2022_PROGRAM_ID)
    ).amount;
    const collBefore = (await getAccount(conn, userCollAta)).amount;
    const gsForBurnMin = await program.account.globalState.fetch(globalState);
    const debtShareMin = BigInt(v0.normalizedDebt.toString()) * BigInt(gsForBurnMin.globalDebtIndex.toString()) / 1_000_000_000_000_000_000n / 50n;
    const amount = debtShareMin > 1_000_000n ? debtShareMin : 1_000_000n;
    const sec = makeSecret();
    const id = burnRequestId(user.publicKey, vault, amount, newRequestNonce());
    const [burnReq] = findPda(
      [BURN_REQUEST_SEED, user.publicKey.toBuffer(), id],
      programId
    );
    const burnIx = await program.methods
      .requestBurn(
        new BN(amount.toString()),
        Array.from(sec.commitment),
        Array.from(sec.pubKey),
        Array.from(sec.pubKey),
        Array.from(id),
        0
      )
      .accounts({
        user: user.publicKey,
        vault,
        globalState,
        marketPool,
        burnRequest: burnReq,
        userPendingReturns: pendingOf(user.publicKey),
        wsxmrMint,
        userWsxmrAta,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction();
    const kickIx = await program.methods
      .kick()
      .accounts({
        kicker: user.publicKey,
        vault,
        auction: auctionOf(vault),
        collateralMint,
        kickerCollateralAta: userCollAta,
        kickerPendingReturns: pendingOf(user.publicKey),
        bondEscrow: bondOf(vault),
        globalState,
        marketPool,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction();
    const redeemIx = await program.methods
      .redeemPar(new BN(amount.toString()))
      .accounts({
        user: user.publicKey,
        vault,
        globalState,
        marketPool,
        auction: auctionOf(vault),
        wsxmrMint,
        userWsxmrAta,
        collateralMint,
        vaultCollateralEscrow: vaultEscrow,
        userCollateralAta: userCollAta,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
      })
      .instruction();
    const tx = new anchor.web3.Transaction().add(burnIx, kickIx, redeemIx);
    let failed = false;
    try {
      await provider.sendAndConfirm(tx, [user]);
    } catch {
      failed = true;
    }
    assert.isTrue(failed, "atomic burn+kick+redeem chain must fail");
    const v1 = await program.account.vault.fetch(vault);
    assert.isFalse(Boolean(v1.kickActive), "vault must not be kicked");
    assert.isNull(
      await conn.getAccountInfo(burnReq),
      "burn request PDA must not exist after the atomic revert"
    );
    const wsAfter = (
      await getAccount(conn, userWsxmrAta, undefined, TOKEN_2022_PROGRAM_ID)
    ).amount;
    const collAfter = (await getAccount(conn, userCollAta)).amount;
    assert.equal(wsAfter.toString(), wsBefore.toString(), "no wsXMR may be burned");
    assert.equal(collAfter.toString(), collBefore.toString(), "no collateral may move");

    // Directional accounting check: with a real in-flight burn reserving part
    // of the debt, a healthy vault must still reject the kick. This burn uses
    // the minimum amount, so the assertion is behavioral rather than a full
    // margin-sizing regression; the atomic revert above is the strict C1 PoC.
    const userWs = (
      await getAccount(conn, userWsxmrAta, undefined, TOKEN_2022_PROGRAM_ID)
    ).amount;
    if (userWs >= amount) {
      const id2 = burnRequestId(user.publicKey, vault, amount, newRequestNonce());
      const [burnReq2] = findPda(
        [BURN_REQUEST_SEED, user.publicKey.toBuffer(), id2],
        programId
      );
      const sec2 = makeSecret();
      await program.methods
        .requestBurn(
          new BN(amount.toString()),
          Array.from(sec2.commitment),
          Array.from(sec2.pubKey),
          Array.from(sec2.pubKey),
          Array.from(id2),
          0
        )
        .accounts({
          user: user.publicKey,
          vault,
          globalState,
          marketPool,
          burnRequest: burnReq2,
          userPendingReturns: pendingOf(user.publicKey),
          wsxmrMint,
          userWsxmrAta,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([user])
        .rpc();
      const brState = await program.account.burnRequest.fetch(burnReq2);
      assert.isAbove(
        Number(brState.lockedCollateral.toString()),
        0,
        "burn must lock collateral"
      );
      await expectReject(
        program.methods
          .kick()
          .accounts({
            kicker: keeper.publicKey,
            vault,
            auction: auctionOf(vault),
            collateralMint,
            kickerCollateralAta: keeperCollAta,
            kickerPendingReturns: pendingOf(keeper.publicKey),
            bondEscrow: bondOf(vault),
            globalState,
            marketPool,
            collateralTokenProgram: TOKEN_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
          })
          .signers([keeper])
          .rpc(),
        "VaultHealthy"
      );
      // Cleanup: wait out the burn deadline, abort, and confirm the lock and
      // pending burn debt are fully released so later tests see a clean vault.
      await waitChainTime(conn, Number(brState.deadline.toString()) + 1);
      const vPreAbort = await program.account.vault.fetch(vault);
      const lockedBefore = BigInt(vPreAbort.lockedCollateral.toString());
      const pendingBurnBefore = BigInt(vPreAbort.pendingBurnDebt.toString());
      await program.methods
        .abortBurn()
        .accounts({
          caller: user.publicKey,
          vault,
          globalState,
          burnRequest: burnReq2,
          wsxmrMint,
          userWsxmrAta,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([user])
        .rpc();
      const v2 = await program.account.vault.fetch(vault);
      assert.equal(
        BigInt(v2.lockedCollateral.toString()).toString(),
        (lockedBefore - BigInt(brState.lockedCollateral.toString()) - BigInt(brState.rewardCollateral.toString())).toString(),
        "abort must release the full burn lock"
      );
      assert.equal(
        (pendingBurnBefore - BigInt(v2.pendingBurnDebt.toString())).toString(),
        amount.toString(),
        "abort must release exactly this burn's pending debt reservation"
      );
    }
  });

  it("N1/M5/M6 regression: static-path kick, redemption grace gate, cure refund", async function () {
    this.timeout(120000);
    // The endogenous cascade above is not needed for liquidation-path coverage:
    // with the oracle inactive a vault is judged at its own declared threshold,
    // so raising the threshold makes it objectively undercovered and kickable.
    const v0 = await program.account.vault.fetch(vault);
    const debt0 = BigInt(v0.normalizedDebt.toString());
    if (debt0 === 0n) {
      console.log("    skipping: vault has no debt");
      return;
    }
    const originalThreshold = BigInt(v0.thresholdLamportsPerWsxmr.toString());
    const backing = BigInt(v0.collateralAmount.toString()) + BigInt(v0.deployedCollateral.toString());
    // Threshold just above 2x the backing/debt ratio: objectively undercovered,
    // but small enough that a 0.01 wsXMR redemption stays inside free collateral.
    const ratio = (backing * 1_000_000_000n) / (debt0 * 100n); // lamports per 0.01 wsXMR unit scale — see below
    // Simpler: required = debt * threshold / 1e8. Pick threshold = 3 * backing * 1e8 / debt (larger than max? clamp).
    let t1 = (3n * backing * 100_000_000n) / debt0;
    const maxT = 1_000_000_000_000_000n;
    if (t1 > maxT) t1 = maxT;
    if (t1 < 15_000_000_000n) t1 = 15_000_000_000n * 2n;
    await rpcWithCu(
      program.methods.setThreshold(new BN(t1.toString())).accounts({ lp: lp.publicKey, vault }),
      [lp]
    );

    // Kick with the static (oracle-inactive) coverage path.
    const aucPda = auctionOf(vault);
    await rpcWithCu(
      program.methods.kick().accounts({
        kicker: keeper.publicKey,
        vault,
        auction: aucPda,
        collateralMint,
        kickerCollateralAta: keeperCollAta,
        kickerPendingReturns: pendingOf(keeper.publicKey),
        bondEscrow: bondOf(vault),
        globalState,
        marketPool,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }),
      [keeper]
    );
    const aucBond = BigInt((await program.account.auction.fetch(aucPda)).bond.toString());
    assert.isAbove(Number(aucBond), 0, "kick must escrow a bond");

    // N1: interactive burn flow is closed while the kick is active.
    {
      const sec = makeSecret();
      const amount = 1_000_000n;
      const nonce =
        newRequestNonce();
      const id = burnRequestId(user.publicKey, vault, amount, nonce);
      const [burnReq] = findPda([BURN_REQUEST_SEED, user.publicKey.toBuffer(), id], programId);
      await expectReject(
        program.methods
          .requestBurn(
            new BN(amount.toString()),
            Array.from(sec.commitment),
            Array.from(sec.pubKey),
            Array.from(sec.pubKey),
            Array.from(id),
            0
          )
          .accounts({
            user: user.publicKey,
            vault,
            globalState,
            marketPool,
            burnRequest: burnReq,
            userPendingReturns: pendingOf(user.publicKey),
            wsxmrMint,
            userWsxmrAta,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
          })
          .signers([user])
          .rpc(),
        "KickActive"
      );
    }

    // M6: redemption stays closed during the LP's grace cure. A same-block
    // kick+redeem must fail before the auction has opened.
    {
      const amount = 500_000n;
      const debtBefore = (await program.account.vault.fetch(vault)).normalizedDebt.toString();
      await expectReject(
        program.methods.redeemPar(new BN(amount.toString())).accounts({
          user: user.publicKey,
          vault,
          globalState,
          marketPool,
          auction: aucPda,
          wsxmrMint,
          userWsxmrAta,
          collateralMint,
          vaultCollateralEscrow: vaultEscrow,
          userCollateralAta: userCollAta,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .signers([user])
        .rpc(),
        "RedemptionNotOpen"
      );
      const debtAfter = (await program.account.vault.fetch(vault)).normalizedDebt.toString();
      assert.equal(debtAfter, debtBefore, "rejected grace redemption must not reduce debt");
    }

    // M5: a covering deposit during grace executes the cure — and the LP cannot
    // starve the kicker's bond refund by omitting the refund accounts (the
    // transaction must fail); with the accounts passed, the refund lands in the
    // kicker's PendingReturns unconditionally.
    const vPreCure = await program.account.vault.fetch(vault);
    const backingNow = BigInt(vPreCure.collateralAmount.toString());
    const debtNow = BigInt(vPreCure.normalizedDebt.toString());
    // required = debt * t1 / 1e8 at the inflated threshold; deposit 1.5x the deficit.
    const required = (debtNow * t1) / 100_000_000n;
    const deficit = required > backingNow ? required - backingNow : 0n;
    const depositAmt = deficit + deficit / 2n + 1_000_000_000n;
    const cureAccounts = {
      lp: lp.publicKey,
      vault,
      globalState,
      marketPool,
      collateralMint,
      lpCollateralAta: lpCollAta,
      vaultCollateralEscrow: vaultEscrow,
      auction: aucPda,
      bondEscrow: bondOf(vault),
      collateralTokenProgram: TOKEN_PROGRAM_ID,
    };
    await mintTo(
      conn,
      admin,
      collateralMint,
      lpCollAta,
      admin,
      depositAmt + 1_000_000_000n,
      [],
      undefined,
      TOKEN_PROGRAM_ID
    );
    await expectReject(
      program.methods
        .depositCollateral(new BN(depositAmt.toString()))
        .accounts({
          ...cureAccounts,
          kickerPendingReturns: null,
          programCollateralPool: null,
        })
        .signers([lp])
        .rpc(),
      "InvalidValue"
    );
    const prBefore = await program.account.pendingReturns.fetch(pendingOf(keeper.publicKey));
    await rpcWithCu(
      program.methods.depositCollateral(new BN(depositAmt.toString())).accounts({
        ...cureAccounts,
        kickerPendingReturns: pendingOf(keeper.publicKey),
        programCollateralPool: programCollateralVault,
      }),
      [lp]
    );
    await rpcWithCu(
      program.methods.setThreshold(new BN(originalThreshold.toString())).accounts({ lp: lp.publicKey, vault }),
      [lp]
    );
    const vCured = await program.account.vault.fetch(vault);
    assert.isFalse(vCured.kickActive, "covering deposit must cancel the kick");
    const prAfter = await program.account.pendingReturns.fetch(pendingOf(keeper.publicKey));
    assert.equal(
      (BigInt(prAfter.collateralAmount.toString()) - BigInt(prBefore.collateralAmount.toString())).toString(),
      aucBond.toString(),
      "cure must refund the full bond into the kicker's PendingReturns"
    );
    const poolBal = (await getAccount(conn, programCollateralVault)).amount;
    assert.isTrue(poolBal >= aucBond, "refund must be backed by the program collateral pool");
  });

  it("activates endogenous risk, rejects undercollateralized mint and healthy kick", async function () {
    this.timeout(90000);
    // H3 regression: oracle use is an explicit authority decision. Without this
    // call the same liquidity can never activate endogenous pricing by itself.
    await expectReject(
      program.methods
        .setOracleEnabled(true)
        .accounts({ authority: keeper.publicKey, globalState, marketPool })
        .signers([keeper])
        .rpc(),
      "OnlyDeployer"
    );
    // L4: enabling the oracle re-prices every vault's liquidation threshold,
    // so activation is a two-step timelocked proposal even for the authority.
    await program.methods
      .setOracleEnabled(true)
      .accounts({ authority: admin.publicKey, globalState, marketPool })
      .signers([admin])
      .rpc();
    let poolAfterProposal = await program.account.marketPool.fetch(marketPool);
    assert.equal(
      poolAfterProposal.oracleEnabled,
      0,
      "first oracle-enable call must only schedule activation"
    );
    const enableAt = Number(poolAfterProposal.oracleEnableAfter.toString());
    assert.isAbove(enableAt, 0, "oracle enable must be scheduled");
    await expectReject(
      program.methods
        .setOracleEnabled(true)
        .accounts({ authority: admin.publicKey, globalState, marketPool })
        .signers([admin])
        .rpc(),
      "SecurityFlagTimelocked"
    );
    await waitChainTime(conn, enableAt + 1);
    await program.methods
      .setOracleEnabled(true)
      .accounts({ authority: admin.publicKey, globalState, marketPool })
      .signers([admin])
      .rpc();
    poolAfterProposal = await program.account.marketPool.fetch(marketPool);
    assert.equal(poolAfterProposal.oracleEnabled, 1, "oracle must be enabled after the timelock");

    // Positive admission control: vault3 is funded above the active 750
    // collateral/wsXMR endogenous mint threshold and can complete a 1 wsXMR mint.
    // Minting directly to the bidder also creates supply not owed by vault1, which
    // the whole-debt auction test below needs because dust necessarily remains in
    // the constant-product pool after the manipulation pump.
    // 6000 SOL covers vault3's later auction-lane burn lock even at the
    // post-pump converged oracle par (~0.1 wsXMR x 1.5 x ~22000 x 1.3), while
    // staying far below the backing that would keep vault3 unkickable at that
    // price (~23760 SOL for 0.9 wsXMR of unreserved debt).
    await program.methods
      .depositCollateral(new BN((6000n * COLLATERAL_UNIT).toString()))
      .accounts({
        kickerPendingReturns: null,
    programCollateralPool: null,
        lp: lp3.publicKey,
        vault: vault3,
        globalState,
        marketPool,
        collateralMint,
        lpCollateralAta: lp3CollAta,
        vaultCollateralEscrow: vault3Escrow,
        auction: null,
        bondEscrow: null,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
      })
      .signers([lp3])
      .rpc();
    const positiveNonce =
      newRequestNonce();
    await runMint(vault3, lp3, user, bidder, WSXMR_UNIT, positiveNonce);

    // Create second vault funding tightly. It is mintable at the static floor
    // but not at the active market threshold: at the measured pre-pump market
    // price (~353 collateral/wsXMR after the bootstrap swaps) the endogenous
    // mint threshold is ~530, so the 110% key bond for a 1 wsXMR mint needs
    // ~583 idle collateral. 300 (+ the small bootstrap deposit) is trivially
    // sufficient at the 12-SOL static floor yet cannot post that bond.
    await program.methods
      .depositCollateral(new BN((300n * COLLATERAL_UNIT).toString()))
      .accounts({
        kickerPendingReturns: null,
    programCollateralPool: null,
        lp: lp2.publicKey,
        vault: vault2,
        globalState,
        marketPool,
        collateralMint,
        lpCollateralAta: lp2CollAta,
        vaultCollateralEscrow: vault2Escrow,
        auction: null,
        bondEscrow: null,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
      })
      .signers([lp2])
      .rpc();
    const nonce =
      newRequestNonce();
    const sec = makeSecret();
    const xmr = WSXMR_UNIT * XMR_TO_WSXMR_DIVISOR;
    const id = mintRequestId(
      user.publicKey,
      vault2,
      xmr,
      sec.commitment,
      nonce
    );
    const [req] = findPda([MINT_REQUEST_SEED, user.publicKey.toBuffer(), id], programId);
    await expectReject(
      rpcWithCu(
        program.methods
          .initiateMint(
            new BN(xmr.toString()),
            Array.from(sec.commitment),
            Array.from(sec.pubKey),
            Array.from(id)
          , 1000, new BN("18446744073709551615"))
          .accounts({
            initiator: user.publicKey,
            recipient: user.publicKey,
            vault: vault2,
            globalState,
            marketPool,
            mintRequest: req,
            griefingEscrow: solEscrow,
            initiatorPendingReturns: pendingOf(user.publicKey),
            systemProgram: SystemProgram.programId,
          }),
        [user]
      ),
      "InsufficientCollateral"
    );

    // The static-path regression cured vault1 only moments ago; the post-pump
    // kick attempt below must wait out the short test kick cooldown first, or
    // it is rejected for the wrong reason (KickOnCooldown). The wait happens
    // BEFORE the pump so the pump stays fresh relative to the TWAP windows.
    {
      const vPrePump = await program.account.vault.fetch(vault);
      const cooldownEnd = Number(vPrePump.lastKickResolved.toString()) + 11;
      if ((await chainNow(conn)) < cooldownEnd) {
        await waitChainTime(conn, cooldownEnd);
      }
    }

    // Push the internal market price upward only after measuring admission at
    // the unmanipulated market. The pump must be large enough that the fully
    // converged price (~64x spot, since post-swap ratio scales with the square
    // of the collateral-side growth) makes every test vault objectively
    // undercollateralized, yet small enough that the still-dominated long
    // window keeps vault1 healthy for the first seconds after the swap — an
    // astronomical pump would reprice even the longest window instantly and
    // the manipulation-resistance assertion below could never hold.
    const poolPrePump = await program.account.marketPool.fetch(marketPool);
    const pumpInput = BigInt(poolPrePump.collateralReserve.toString()) * 7n;
    await rpcWithCu(
      program.methods
        .swap(true, new BN(pumpInput.toString()), new BN(1))
        .accounts({
          user: user.publicKey,
          globalState,
          marketPool,
          collateralMint,
          wsxmrMint,
          marketCollateralVault,
          marketWsxmrVault,
          userCollateralAta: userCollAta,
          userWsxmrAta,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        }),
      [user]
    );

    // A kick immediately after the pump must not use the manipulated spot as proof:
    // vault1 is still healthy at the pre-pump multi-window liquidation price.
    await expectReject(
      program.methods
        .kick()
        .accounts({
          kicker: keeper.publicKey,
          vault,
          auction: auctionOf(vault),
          collateralMint,
          kickerCollateralAta: keeperCollAta,
          kickerPendingReturns: pendingOf(keeper.publicKey),
          bondEscrow: bondOf(vault),
          globalState,
          marketPool,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([keeper])
        .rpc(),
      "VaultHealthyEndogenous"
    );

    // Existing vault is objectively well-backed relative to debt even after the pump only if it has enough collateral;
    // if it is unhealthy this assertion is skipped here. The dedicated positive auction test below performs the real kick.
  });

  it("covers resolve_burn_for_auction, resolve_kick freeze, reauction, and backstop", async function () {
    this.timeout(420000);
    // vault3 has exactly the positive endogenous mint from the previous test
    // (recipient: bidder). Leave that burn unproposed, kick the vault after the
    // pump has aged into the TWAP, then resolve the in-flight burn through the
    // auction lane before resolving the auction itself.
    await waitChainTime(conn, (await chainNow(conn)) + 28);

    const burnAmount = 10_000_000n; // 0.1 wsXMR
    const burnNonce = newRequestNonce();
    const burnId = burnRequestId(bidder.publicKey, vault3, burnAmount, burnNonce);
    const [burnReq] = findPda([BURN_REQUEST_SEED, bidder.publicKey.toBuffer(), burnId], programId);
    const burnSec = makeSecret();
    await program.methods
      .requestBurn(
        new BN(burnAmount.toString()),
        Array.from(burnSec.commitment),
        Array.from(burnSec.pubKey),
        Array.from(burnSec.pubKey),
        Array.from(burnId),
        0
      )
      .accounts({
        user: bidder.publicKey,
        vault: vault3,
        globalState,
        marketPool,
        burnRequest: burnReq,
        userPendingReturns: pendingOf(bidder.publicKey),
        wsxmrMint,
        userWsxmrAta: bidderWsxmrAta,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([bidder])
      .rpc();

    const auc3 = auctionOf(vault3);
    await rpcWithCu(
      program.methods.kick().accounts({
        kicker: keeper.publicKey,
        vault: vault3,
        auction: auc3,
        collateralMint,
        kickerCollateralAta: keeperCollAta,
        kickerPendingReturns: pendingOf(keeper.publicKey),
        bondEscrow: bondOf(vault3),
        globalState,
        marketPool,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }),
      [keeper]
    );
    const kick1 = await program.account.auction.fetch(auc3);

    // resolve_burn_for_auction becomes available once grace ends, even before
    // open_auction. For an unproposed request the user is re-minted their wsXMR
    // and the vault's burn lock/pending-debt accounting is removed atomically.
    await waitChainTime(conn, Number(kick1.kickTime.toString()) + 15 + 1);
    const bidderWsBeforeResolve = (
      await getAccount(conn, bidderWsxmrAta, undefined, TOKEN_2022_PROGRAM_ID)
    ).amount;
    const vBeforeResolve = await program.account.vault.fetch(vault3);
    await rpcWithCu(
      program.methods.resolveBurnForAuction().accounts({
        caller: keeper.publicKey,
        vault: vault3,
        auction: auc3,
        globalState,
        burnRequest: burnReq,
        userPendingReturns: pendingOf(bidder.publicKey),
        wsxmrMint,
        userWsxmrAta: bidderWsxmrAta,
        collateralMint,
        vaultCollateralEscrow: vault3Escrow,
        collateralEscrow: programCollateralVault,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }),
      [keeper]
    );
    const burnAfterResolve = await program.account.burnRequest.fetch(burnReq);
    assert.isTrue(burnAfterResolve.status.cancelled !== undefined, "unproposed burn must cancel");
    const bidderWsAfterResolve = (
      await getAccount(conn, bidderWsxmrAta, undefined, TOKEN_2022_PROGRAM_ID)
    ).amount;
    assert.equal(
      (bidderWsAfterResolve - bidderWsBeforeResolve).toString(),
      burnAmount.toString(),
      "unproposed auction burn resolution must re-mint the user's wsXMR"
    );
    const vAfterResolve = await program.account.vault.fetch(vault3);
    assert.equal(
      BigInt(vAfterResolve.activeBurnCount.toString()),
      BigInt(vBeforeResolve.activeBurnCount.toString()) - 1n,
      "auction burn resolution must clear the active burn counter"
    );

    // Permissionlessly unwind vault3's direct co-LP position. This both covers
    // the liquidation unwind path and satisfies the deployed-collateral gate for
    // the inconclusive auction resolution.
    const positions3 = (await program.account.coLpPosition.all()).filter(
      (entry: any) => entry.account.vault.equals(vault3) && entry.account.active
    );
    assert.isNotEmpty(positions3, "vault3 must have an active co-LP position to unwind");
    for (const entry of positions3) {
      const posUser = entry.account.user as PublicKey;
      await rpcWithCu(
        program.methods.unwindCoLp().accounts({
          caller: keeper.publicKey,
          vault: vault3,
          globalState,
          marketPool,
          coLpPosition: entry.publicKey,
          collateralMint,
          wsxmrMint,
          vaultCollateralEscrow: vault3Escrow,
          marketCollateralVault,
          marketWsxmrVault,
          userCollateralAta: collateralAta(collateralMint, posUser),
          userWsxmrAta: wsxmrAta(posUser),
          lpWsxmrAta: posUser.equals(lp3.publicKey) ? null : lp3WsxmrAta,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        }),
        [keeper]
      );
    }
    assert.equal(
      (await program.account.vault.fetch(vault3)).deployedCollateral.toString(),
      "0",
      "liquidation unwinds must recall all deployed collateral"
    );

    // Let the first auction expire without a bid. resolve_kick freezes the
    // vault and forfeits the bond into vault equity.
    await waitChainTime(conn, Number(kick1.auctionEnd.toString()) + 1);
    const vBeforeFreeze = await program.account.vault.fetch(vault3);
    await rpcWithCu(
      program.methods.resolveKick().accounts({
        caller: keeper.publicKey,
        vault: vault3,
        auction: auc3,
        collateralMint,
        bondEscrow: bondOf(vault3),
        vaultCollateralEscrow: vault3Escrow,
        kickerPendingReturns: pendingOf(keeper.publicKey),
        programCollateralPool: programCollateralVault,
        globalState,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
      }),
      [keeper]
    );
    const frozen3 = await program.account.vault.fetch(vault3);
    assert.isTrue(frozen3.frozen, "expired inconclusive auction must freeze the vault");
    assert.isFalse(frozen3.kickActive, "freeze must clear kick_active");
    assert.isTrue(
      BigInt(frozen3.collateralAmount.toString()) >= BigInt(vBeforeFreeze.collateralAmount.toString()),
      "forfeited bond must remain in vault equity"
    );

    // A frozen vault gets exactly one reauction. Wait out the short test cooldown,
    // reauction, and let that auction expire as well.
    const cooldownTarget = BigInt(frozen3.lastKickResolved.toString()) + 10n;
    await waitChainTime(conn, Number(cooldownTarget));
    await rpcWithCu(
      program.methods.reauction().accounts({
        kicker: keeper.publicKey,
        vault: vault3,
        auction: auc3,
        collateralMint,
        kickerCollateralAta: keeperCollAta,
        kickerPendingReturns: pendingOf(keeper.publicKey),
        bondEscrow: bondOf(vault3),
        globalState,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }),
      [keeper]
    );
    const reauctioned3 = await program.account.vault.fetch(vault3);
    assert.isFalse(reauctioned3.frozen, "reauction must unfreeze the vault while live");
    assert.isTrue(reauctioned3.kickActive, "reauction must start a live kick");
    assert.isTrue(reauctioned3.reauctionUsed, "reauction must be single-use");
    const kick2 = await program.account.auction.fetch(auc3);
    await waitChainTime(conn, Number(kick2.auctionEnd.toString()) + 1);

    // vault4 backstops the frozen vault. Backstop performs the expired-auction
    // freeze inline, moves remaining collateral, and assumes the debt without
    // changing global debt.
    // L4 coverage is now evaluated at the active endogenous coverage threshold,
    // not merely vault4's static declared terms. After the deliberate 64x pump
    // that threshold is tens of thousands of collateral per wsXMR, so capitalize
    // the absorber aggressively before assuming vault3's debt.
    const backstopFunding = 100_000n * COLLATERAL_UNIT;
    await mintTo(
      conn,
      admin,
      collateralMint,
      lp4CollAta,
      admin,
      backstopFunding,
      [],
      undefined,
      TOKEN_PROGRAM_ID
    );
    await rpcWithCu(
      program.methods.depositCollateral(new BN(backstopFunding.toString())).accounts({
        kickerPendingReturns: null,
        programCollateralPool: null,
        lp: lp4.publicKey,
        vault: vault4,
        globalState,
        marketPool,
        collateralMint,
        lpCollateralAta: lp4CollAta,
        vaultCollateralEscrow: vault4Escrow,
        auction: null,
        bondEscrow: null,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
      }),
      [lp4]
    );

    const gsBeforeBackstop = await program.account.globalState.fetch(globalState);
    const oldBefore = await program.account.vault.fetch(vault3);
    const newBefore = await program.account.vault.fetch(vault4);
    await rpcWithCu(
      program.methods.backstopVault().accounts({
        newLp: lp4.publicKey,
        oldVault: vault3,
        newVault: vault4,
        auction: auc3,
        bondEscrow: bondOf(vault3),
        kickerCollateralAta: null,
        globalState,
          marketPool,
        collateralMint,
        oldVaultCollateralEscrow: vault3Escrow,
        newVaultCollateralEscrow: vault4Escrow,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }),
      [lp4]
    );
    const oldAfter = await program.account.vault.fetch(vault3);
    const newAfter = await program.account.vault.fetch(vault4);
    const gsAfterBackstop = await program.account.globalState.fetch(globalState);
    assert.equal(oldAfter.normalizedDebt.toString(), "0", "backstop must empty old-vault debt");
    assert.isFalse(oldAfter.frozen, "backstop must unfreeze the empty old vault");
    assert.equal(
      (BigInt(newAfter.normalizedDebt.toString()) - BigInt(newBefore.normalizedDebt.toString())).toString(),
      BigInt(oldBefore.normalizedDebt.toString()).toString(),
      "backstopping vault must assume exactly the old normalized debt"
    );
    assert.equal(
      gsAfterBackstop.globalTotalDebt.toString(),
      gsBeforeBackstop.globalTotalDebt.toString(),
      "backstop must move debt between vaults without changing global debt"
    );
  });

  it("executes endogenous-gated kick → open auction → whole-debt bid", async function () {
    this.timeout(130000);
    // Ensure the pumped price has fully aged into all short local windows.
    await waitChainTime(conn, (await chainNow(conn)) + 28);
    const kColl = keeperCollAta;

    await rpcWithCu(
      program.methods.kick().accounts({
        kicker: keeper.publicKey,
        vault,
        auction: auctionOf(vault),
        collateralMint,
        kickerCollateralAta: kColl,
        kickerPendingReturns: pendingOf(keeper.publicKey),
        bondEscrow: bondOf(vault),
        globalState,
        marketPool,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }),
      [keeper]
    );

    // ── N1 regression: the interactive burn flow is closed during a kick ──
    {
      const sec = makeSecret();
      const amount = 1_000_000n;
      const nonce =
        newRequestNonce();
      const id = burnRequestId(user.publicKey, vault, amount, nonce);
      const [burnReq] = findPda([BURN_REQUEST_SEED, user.publicKey.toBuffer(), id], programId);
      await expectReject(
        program.methods
          .requestBurn(
            new BN(amount.toString()),
            Array.from(sec.commitment),
            Array.from(sec.pubKey),
            Array.from(sec.pubKey),
            Array.from(id),
            0
          )
          .accounts({
            user: user.publicKey,
            vault,
            globalState,
            marketPool,
            burnRequest: burnReq,
            userPendingReturns: pendingOf(user.publicKey),
            wsxmrMint,
            userWsxmrAta,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
          })
          .signers([user])
          .rpc(),
        "KickActive"
      );
    }

    // ── N1/N2/M6 regression: atomic par redemption is gated until auction open ──
    // During grace it must reject; after open_auction it burns wsXMR, pays
    // pro-rata collateral and reduces debt in one transaction — nothing left in
    // flight that could block the auction settlement path.
    const redeemPar = async (amount: bigint) => {
      const vBefore = await program.account.vault.fetch(vault);
      const collBefore = (await getAccount(conn, userCollAta)).amount;
      await rpcWithCu(
        program.methods.redeemPar(new BN(amount.toString())).accounts({
          user: user.publicKey,
          vault,
          globalState,
          marketPool,
          auction: auctionOf(vault),
          wsxmrMint,
          userWsxmrAta,
          collateralMint,
          vaultCollateralEscrow: vaultEscrow,
          userCollateralAta: userCollAta,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        }),
        [user]
      );
      const vAfter = await program.account.vault.fetch(vault);
      const collAfter = (await getAccount(conn, userCollAta)).amount;
      const payout = collAfter - collBefore;
      assert.isTrue(payout > 0n, "redemption must pay collateral to the redeemer");
      assert.isTrue(
        BigInt(vBefore.normalizedDebt.toString()) > BigInt(vAfter.normalizedDebt.toString()),
        "redemption must reduce vault debt atomically"
      );
      assert.equal(
        (BigInt(vBefore.collateralAmount.toString()) - BigInt(vAfter.collateralAmount.toString())).toString(),
        payout.toString(),
        "vault collateral decrease must exactly match the redeemer payout"
      );
      return payout;
    };
    await expectReject(
      program.methods.redeemPar(new BN(1_000_000)).accounts({
        user: user.publicKey,
        vault,
        globalState,
        marketPool,
        auction: auctionOf(vault),
        wsxmrMint,
        userWsxmrAta,
        collateralMint,
        vaultCollateralEscrow: vaultEscrow,
        userCollateralAta: userCollAta,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
      })
      .signers([user])
      .rpc(),
      "RedemptionNotOpen"
    );

    // Permissionless unwind of every remaining co-LP position is required
    // before open_auction. Position nonces are client-chosen random ids since
    // M4, so scan the position accounts rather than guessing a small sequence.
    const poolVault = await program.account.vault.fetch(vault);
    if (BigInt(poolVault.deployedCollateral.toString()) > 0n) {
      const openPositions = (await program.account.coLpPosition.all()).filter(
        (entry: any) => entry.account.vault.equals(vault) && entry.account.active
      );
      for (const entry of openPositions) {
        const pos = entry.publicKey;
        const p = entry.account;
        const posUser = p.user as PublicKey;
        const posCollAta = collateralAta(collateralMint, posUser);
        const posWsxmrAta = wsxmrAta(posUser);
        let expectedUserCollDelta: bigint | null = null;
        let expectedUserWsDelta: bigint | null = null;
        let userCollBefore = 0n;
        let userWsBefore = 0n;
        if (posUser.equals(user.publicKey)) {
          // Value-split regression oracle: unwind splits the withdrawn principal
          // basket by VALUE at the manipulation-resistant TWAP, not by asset
          // composition — that is what stops a swap→unwind→swap sandwich from
          // moving value between the vault and the user (post-d426c6e design).
          // Each party supplied half the position's value at entry and receives
          // half at exit; input-token fees still split in kind 50/50 with odd
          // units favoring the user. After the manipulation pump has fully aged
          // into every TWAP window and no further swaps occurred, the converged
          // TWAP equals the constant post-pump spot price (up to integer dust),
          // so the pool ratio itself is the fair price here.
          const poolBefore = await program.account.marketPool.fetch(marketPool);
          const liquidity = BigInt(p.liquidity.toString());
          const totalShares = BigInt(poolBefore.totalShares.toString());
          const collOut =
            (BigInt(poolBefore.collateralReserve.toString()) * liquidity) /
            totalShares;
          const wsOut =
            (BigInt(poolBefore.wsxmrReserve.toString()) * liquidity) /
            totalShares;
          const q18 = 1_000_000_000_000_000_000n;
          const collIndexDelta =
            BigInt(poolBefore.collateralFeeIndex.toString()) -
            BigInt(p.collateralFeeIndexCheckpoint.toString());
          const wsIndexDelta =
            BigInt(poolBefore.wsxmrFeeIndex.toString()) -
            BigInt(p.wsxmrFeeIndexCheckpoint.toString());
          const collFees = ((liquidity * collIndexDelta) / q18 > collOut)
            ? collOut
            : (liquidity * collIndexDelta) / q18;
          const wsFees = ((liquidity * wsIndexDelta) / q18 > wsOut)
            ? wsOut
            : (liquidity * wsIndexDelta) / q18;
          const collPrincipal = collOut - collFees;
          const wsPrincipal = wsOut - wsFees;
          const fairPrice =
            (BigInt(poolBefore.collateralReserve.toString()) * 100_000_000n) /
            BigInt(poolBefore.wsxmrReserve.toString());
          const wsValue = (wsPrincipal * fairPrice) / 100_000_000n;
          const vaultTarget = (collPrincipal + wsValue) / 2n;
          let userCollPrincipalOut: bigint;
          let userWsPrincipalOut: bigint;
          if (vaultTarget <= collPrincipal) {
            userCollPrincipalOut = collPrincipal - vaultTarget;
            userWsPrincipalOut = wsPrincipal;
          } else {
            const wsNeeded =
              ((vaultTarget - collPrincipal) * 100_000_000n) / fairPrice;
            const vaultWs = wsNeeded < wsPrincipal ? wsNeeded : wsPrincipal;
            userCollPrincipalOut = 0n;
            userWsPrincipalOut = wsPrincipal - vaultWs;
          }
          expectedUserCollDelta =
            userCollPrincipalOut + (collFees - collFees / 2n);
          expectedUserWsDelta =
            userWsPrincipalOut + (wsFees - wsFees / 2n);
          userCollBefore = (await getAccount(conn, posCollAta)).amount;
          userWsBefore = (
            await getAccount(conn, posWsxmrAta, undefined, TOKEN_2022_PROGRAM_ID)
          ).amount;
        }
        await rpcWithCu(
          program.methods.unwindCoLp().accounts({
            caller: keeper.publicKey,
            vault,
            globalState,
            marketPool,
            coLpPosition: pos,
            collateralMint,
            wsxmrMint,
            vaultCollateralEscrow: vaultEscrow,
            marketCollateralVault,
            marketWsxmrVault,
            userCollateralAta: posCollAta,
            userWsxmrAta: posWsxmrAta,
            lpWsxmrAta: posUser.equals(lp.publicKey) ? null : lpWsxmrAta,
            collateralTokenProgram: TOKEN_PROGRAM_ID,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
          }),
          [keeper]
        );
        if (expectedUserCollDelta !== null && expectedUserWsDelta !== null) {
          const userCollAfter = (await getAccount(conn, posCollAta)).amount;
          const userWsAfter = (
            await getAccount(conn, posWsxmrAta, undefined, TOKEN_2022_PROGRAM_ID)
          ).amount;
          // The fair price is the converged TWAP while the oracle uses spot —
          // identical once every window is post-pump, up to per-bucket integer
          // truncation dust that the 50/50 value target then halves. Tolerance
          // is a small fraction of a SOL against multi-SOL legs.
          const dust = 5_000_000n;
          const collDelta = userCollAfter - userCollBefore;
          const wsDelta = userWsAfter - userWsBefore;
          assert.isTrue(
            collDelta >= expectedUserCollDelta - dust &&
              collDelta <= expectedUserCollDelta + dust,
            `user collateral delta ${collDelta} must match the value-split expectation ${expectedUserCollDelta} within dust`
          );
          assert.isTrue(
            wsDelta >= expectedUserWsDelta - 2n &&
              wsDelta <= expectedUserWsDelta + 2n,
            `user wsXMR delta ${wsDelta} must match the value-split expectation ${expectedUserWsDelta} within dust`
          );
        }
      }
    }

    // Wait through grace+open delay, then open the auction.
    const aucBeforeOpen = await program.account.auction.fetch(auctionOf(vault));
    await waitChainTime(
      conn,
      Number(aucBeforeOpen.kickTime.toString()) + 15 + 10 + 1
    );

    // open_auction refuses while any burn is active. Resolve every in-flight
    // burn vault1 accumulated over the earlier regression tests (all are
    // unproposed, so resolution cancels them and re-mints the user's wsXMR),
    // mirroring the permissionless liquidator flow.
    const activeBurns = (await program.account.burnRequest.all()).filter(
      (entry: any) =>
        entry.account.lpVault.equals(vault) &&
        (entry.account.status.requested !== undefined ||
          entry.account.status.proposed !== undefined ||
          entry.account.status.committed !== undefined)
    );
    for (const entry of activeBurns) {
      const burnUser = entry.account.user as PublicKey;
      const burnUserWsAta = getAssociatedTokenAddressSync(
        wsxmrMint,
        burnUser,
        true,
        TOKEN_2022_PROGRAM_ID
      );
      await rpcWithCu(
        program.methods.resolveBurnForAuction().accounts({
          caller: keeper.publicKey,
          vault,
          auction: auctionOf(vault),
          globalState,
          burnRequest: entry.publicKey,
          userPendingReturns: pendingOf(burnUser),
          wsxmrMint,
          userWsxmrAta: burnUserWsAta,
          collateralMint,
          vaultCollateralEscrow: vaultEscrow,
          collateralEscrow: programCollateralVault,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        }),
        [keeper]
      );
    }

    await program.methods
      .openAuction()
      .accounts({ caller: keeper.publicKey, vault, auction: auctionOf(vault) })
      .signers([keeper])
      .rpc();
    // open_auction only marks the offering open; the bid phase starts after
    // AUCTION_OPEN_DELAY_SECONDS measured from the recorded open_time. Wait out
    // the test-lifecycle delay before exercising the winning-bid path.
    await waitChainTime(conn, (await chainNow(conn)) + 12);
    // ── N2 regression: post-open redemptions shrink the bidder offering 1:1 ──
    {
      const aucPre = await program.account.auction.fetch(auctionOf(vault));
      const payout = await redeemPar(1_000_000n);
      const aucPost = await program.account.auction.fetch(auctionOf(vault));
      assert.equal(
        (BigInt(aucPre.offeredCollateral.toString()) - BigInt(aucPost.offeredCollateral.toString())).toString(),
        payout.toString(),
        "offered collateral must shrink exactly by the redemption payout"
      );
    }

    const debtBefore = BigInt(
      (await program.account.vault.fetch(vault)).normalizedDebt.toString()
    );
    const { createTransferInstruction } = await import("@solana/spl-token");
    const fundBidTx = new anchor.web3.Transaction();
    const userBal = (
      await getAccount(conn, userWsxmrAta, undefined, TOKEN_2022_PROGRAM_ID)
    ).amount;
    if (userBal > 0n)
      fundBidTx.add(
        createTransferInstruction(
          userWsxmrAta,
          bidderWsxmrAta,
          user.publicKey,
          userBal,
          [],
          TOKEN_2022_PROGRAM_ID
        )
      );
    const lpBal = (
      await getAccount(conn, lpWsxmrAta, undefined, TOKEN_2022_PROGRAM_ID)
    ).amount;
    if (lpBal > 0n)
      fundBidTx.add(
        createTransferInstruction(
          lpWsxmrAta,
          bidderWsxmrAta,
          lp.publicKey,
          lpBal,
          [],
          TOKEN_2022_PROGRAM_ID
        )
      );
    if (fundBidTx.instructions.length)
      await provider.sendAndConfirm(fundBidTx, [user, lp]);

    const fakeBidMint = await createMint(
      conn,
      admin,
      admin.publicKey,
      null,
      8,
      undefined,
      undefined,
      TOKEN_2022_PROGRAM_ID
    );
    const fakeBidderWsxmrAta = await createToken2022Ata(
      fakeBidMint,
      bidder.publicKey
    );
    await expectReject(
      program.methods
        .bid(new BN("1"))
        .accounts({
          bidder: bidder.publicKey,
          vault,
          auction: auctionOf(vault),
          collateralMint,
          kickerPendingReturns: pendingOf(keeper.publicKey),
          programCollateralPool: programCollateralVault,
          bidderCollateralAta: bidderCollAta,
          bondEscrow: bondOf(vault),
          globalState,
          wsxmrMint: fakeBidMint,
          bidderWsxmrAta: fakeBidderWsxmrAta,
          vaultCollateralEscrow: vaultEscrow,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .signers([bidder])
        .rpc(),
      "InvalidWsxmrAccount"
    );

    const kickerPrBeforeBid = BigInt(
      (await program.account.pendingReturns.fetch(pendingOf(keeper.publicKey))).collateralAmount.toString()
    );
    // Full clear: bid the entire auctionable (non-abandoned) debt in one tranche.
    const vForFullBid = await program.account.vault.fetch(vault);
    const gsForFullBid = await program.account.globalState.fetch(globalState);
    const fullBidDebt =
      (BigInt(vForFullBid.normalizedDebt.toString()) *
        BigInt(gsForFullBid.globalDebtIndex.toString())) /
        1_000_000_000_000_000_000n -
      BigInt(vForFullBid.abandonedBurnDebt?.toString() || "0");
    await rpcWithCu(
      program.methods.bid(new BN(fullBidDebt.toString())).accounts({
        bidder: bidder.publicKey,
        vault,
        auction: auctionOf(vault),
        collateralMint,
        kickerPendingReturns: pendingOf(keeper.publicKey),
        programCollateralPool: programCollateralVault,
        bidderCollateralAta: bidderCollAta,
        bondEscrow: bondOf(vault),
        globalState,
        wsxmrMint,
        bidderWsxmrAta,
        vaultCollateralEscrow: vaultEscrow,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
      }),
      [bidder]
    );
    const v = await program.account.vault.fetch(vault);
    assert.isFalse(v.kickActive);
    assert.equal(v.normalizedDebt.toString(), "0");
    const kickerPrAfterBid = BigInt(
      (await program.account.pendingReturns.fetch(pendingOf(keeper.publicKey))).collateralAmount.toString()
    );
    assert.isTrue(
      kickerPrAfterBid > kickerPrBeforeBid,
      "F3: bid() must credit kicker bond + chip to PendingReturns"
    );
    const bidBal = await getAccount(
      conn,
      bidderCollAta,
      undefined,
      TOKEN_PROGRAM_ID
    );
    assert.isTrue(bidBal.amount > 0n);
  });

  it("L1 regression: debt-free unwind returns the vault wsXMR share without burning supply", async function () {
    this.timeout(60000);
    const positions2 = (await program.account.coLpPosition.all()).filter(
      (entry: any) => entry.account.vault.equals(vault2) && entry.account.active
    );
    assert.isNotEmpty(positions2, "vault2 must retain a debt-free direct position");
    const supplyBefore = (
      await getAccount(conn, marketWsxmrVault, undefined, TOKEN_2022_PROGRAM_ID)
    ).amount;
    void supplyBefore;
    const mintBefore = await conn.getTokenSupply(wsxmrMint);
    for (const entry of positions2) {
      const posUser = entry.account.user as PublicKey;
      await rpcWithCu(
        program.methods.unwindCoLp().accounts({
          caller: lp2.publicKey,
          vault: vault2,
          globalState,
          marketPool,
          coLpPosition: entry.publicKey,
          collateralMint,
          wsxmrMint,
          vaultCollateralEscrow: vault2Escrow,
          marketCollateralVault,
          marketWsxmrVault,
          userCollateralAta: collateralAta(collateralMint, posUser),
          userWsxmrAta: wsxmrAta(posUser),
          lpWsxmrAta: posUser.equals(lp2.publicKey) ? null : lp2WsxmrAta,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        }),
        [lp2]
      );
    }
    const mintAfter = await conn.getTokenSupply(wsxmrMint);
    assert.equal(
      mintAfter.value.amount,
      mintBefore.value.amount,
      "debt-free unwind must not burn ordinary circulating wsXMR supply"
    );
    assert.equal(
      (await program.account.vault.fetch(vault2)).deployedCollateral.toString(),
      "0",
      "debt-free position must unwind completely"
    );
  });

  it("rejects wrong signer withdrawal and withdraws pending collateral returns to the correct ATA", async () => {
    await expectReject(
      program.methods
        .withdrawCollateral(new BN(1))
        .accounts({
          lp: lp2.publicKey,
          vault,
          globalState,
          marketPool,
          collateralMint,
          lpCollateralAta: lp2CollAta,
          vaultCollateralEscrow: vaultEscrow,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
        })
        .signers([lp2])
        .rpc()
    );

    const pr = await program.account.pendingReturns.fetch(
      pendingOf(user.publicKey)
    );
    const amount = BigInt(pr.collateralAmount.toString());
    if (amount > 0n) {
      await program.methods
        .withdrawCollateralReturns()
        .accounts({
          owner: user.publicKey,
          pendingReturns: pendingOf(user.publicKey),
          globalState,
          collateralMint,
          collateralEscrow: programCollateralVault,
          ownerCollateralAta: userCollAta,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([user])
        .rpc();
      const after = await program.account.pendingReturns.fetch(
        pendingOf(user.publicKey)
      );
      assert.equal(after.collateralAmount.toString(), "0");
    }
  });

  it("F1 & F2 regression: abandoned burn does not deadlock whole-debt auction and secret-bearing burn close respects grace", async function () {
    this.timeout(180000);
    // Dedicated fresh LP vault so debt & collateral are completely isolated.
    const lpAb = Keypair.generate();
    const holderAb = Keypair.generate();
    await airdrop(lpAb.publicKey, 10);
    await airdrop(holderAb.publicKey, 5);
    const lpAbCollAta = await createCollAta(collateralMint, lpAb.publicKey);
    const holderAbCollAta = await createCollAta(collateralMint, holderAb.publicKey);
    await mintTo(conn, admin, collateralMint, lpAbCollAta, admin, 100_000_000_000n, [], undefined, TOKEN_PROGRAM_ID); // 100 SOL
    const lpAbWsxmrAta = await createToken2022Ata(wsxmrMint, lpAb.publicKey);
    const holderAbWsxmrAta = await createToken2022Ata(wsxmrMint, holderAb.publicKey);
    await program.methods
      .initializePendingReturns()
      .accounts({
        owner: holderAb.publicKey,
        pendingReturns: pendingOf(holderAb.publicKey),
        systemProgram: SystemProgram.programId,
      })
      .signers([holderAb])
      .rpc();

    const [vaultAb] = findPda([VAULT_SEED, lpAb.publicKey.toBuffer()], programId);
    const [vaultAbEscrow] = findPda([VAULT_COLLATERAL_SEED, vaultAb.toBuffer()], programId);
    const [allowAb] = findPda([VAULT_ALLOWLIST_SEED, lpAb.publicKey.toBuffer()], programId);
    await program.methods
      .setVaultAllowlist(lpAb.publicKey, true)
      .accounts({
        authority: admin.publicKey,
        globalState,
        vaultAllowlistEntry: allowAb,
        systemProgram: SystemProgram.programId,
      })
      .rpc();
    await program.methods
      .createVault()
      .accounts({
        lp: lpAb.publicKey,
        vault: vaultAb,
        globalState,
        vaultAllowlistEntry: allowAb,
        collateralMint,
        vaultCollateralEscrow: vaultAbEscrow,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([lpAb])
      .rpc();
    const mpBeforeAb = await program.account.marketPool.fetch(marketPool);
    if (BigInt(mpBeforeAb.bootstrapDebtCap.toString()) === 0n) {
      await setCaps(100n * WSXMR_UNIT, 50n * WSXMR_UNIT);
    }
    // 12 SOL/wsXMR threshold, short burn timeout (15s), 30 SOL deposit.
    await program.methods
      .setThreshold(new BN(MIN_THRESHOLD.toString()))
      .accounts({ lp: lpAb.publicKey, vault: vaultAb })
      .signers([lpAb])
      .rpc();
    await program.methods
      .setBurnTimeout(new BN(15))
      .accounts({ lp: lpAb.publicKey, vault: vaultAb })
      .signers([lpAb])
      .rpc();
    await program.methods
      .depositCollateral(new BN((30_000_000_000n).toString()))
      .accounts({
        lp: lpAb.publicKey,
        vault: vaultAb,
        globalState,
        marketPool,
        auction: null,
        collateralMint,
        lpCollateralAta: lpAbCollAta,
        vaultCollateralEscrow: vaultAbEscrow,
        bondEscrow: null,
        kickerPendingReturns: null,
        programCollateralPool: null,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
      })
      .signers([lpAb])
      .rpc();

    // Mint 0.2 wsXMR to holderAb (total vault debt = 0.2 wsXMR, 0% fee).
    const mintAmt = 20_000_000n;
    const xmrAmt = mintAmt * XMR_TO_WSXMR_DIVISOR;
    const mSec = makeSecret();
    const mLpSec = makeSecret();
    const mNonce = newRequestNonce();
    const mId = mintRequestId(holderAb.publicKey, vaultAb, xmrAmt, mSec.commitment, mNonce);
    const [mReq] = findPda([MINT_REQUEST_SEED, holderAb.publicKey.toBuffer(), mId], programId);
    await rpcWithCu(
      program.methods
        .initiateMint(
          new BN(xmrAmt.toString()),
          Array.from(mSec.commitment),
          Array.from(mSec.pubKey),
          Array.from(mId),
          0,
          new BN(0)
        )
        .accounts({
          initiator: holderAb.publicKey,
          recipient: holderAb.publicKey,
          vault: vaultAb,
          globalState,
          marketPool,
          mintRequest: mReq,
          griefingEscrow: solEscrow,
          initiatorPendingReturns: pendingOf(holderAb.publicKey),
          systemProgram: SystemProgram.programId,
        }),
      [holderAb]
    );
    await rpcWithCu(
      program.methods
        .provideLpKey(
          Array.from(mLpSec.pubKey),
          Array.from(mLpSec.pubKey),
          Array.from(mLpSec.commitment)
        )
        .accounts({
          lp: lpAb.publicKey,
          vault: vaultAb,
          globalState,
          marketPool,
          mintRequest: mReq,
        }),
      [lpAb]
    );
    await rpcWithCu(
      program.methods
        .setMintReady()
        .accounts({
          lp: lpAb.publicKey,
          vault: vaultAb,
          globalState,
          marketPool,
          mintRequest: mReq,
        }),
      [lpAb]
    );
    await rpcWithCu(
      program.methods
        .revealSecret(Array.from(mSec.secret))
        .accounts({
          caller: holderAb.publicKey,
          mintRequest: mReq,
        }),
      [holderAb]
    );
    await rpcWithCu(
      program.methods
        .finalizeMint()
        .accounts({
          caller: holderAb.publicKey,
          vault: vaultAb,
          globalState,
          marketPool,
          mintRequest: mReq,
          wsxmrMint,
          recipientWsxmrAta: holderAbWsxmrAta,
          lpWsxmrAta: lpAbWsxmrAta,
          pendingReturns: pendingOf(holderAb.publicKey),
          collateralMint,
          vaultCollateralEscrow: vaultAbEscrow,
          collateralEscrow: programCollateralVault,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        }),
      [holderAb]
    );

    // Holder burns half (0.1 wsXMR), LP proposes hash, user never commits -> LP abandons.
    const burnHalf = 10_000_000n;
    const bSec = makeSecret();
    const bLpSec = makeSecret();
    const bId = burnRequestId(holderAb.publicKey, vaultAb, burnHalf, newRequestNonce());
    const [bReq] = findPda([BURN_REQUEST_SEED, holderAb.publicKey.toBuffer(), bId], programId);
    await rpcWithCu(
      program.methods
        .requestBurn(
          new BN(burnHalf.toString()),
          Array.from(bSec.commitment),
          Array.from(bSec.pubKey),
          Array.from(bSec.pubKey),
          Array.from(bId),
          0
        )
        .accounts({
          user: holderAb.publicKey,
          vault: vaultAb,
          globalState,
          marketPool,
          burnRequest: bReq,
          userPendingReturns: pendingOf(holderAb.publicKey),
          wsxmrMint,
          userWsxmrAta: holderAbWsxmrAta,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        }),
      [holderAb]
    );
    await rpcWithCu(
      program.methods
        .proposeHash(
          Array.from(bLpSec.commitment),
          Array.from(bLpSec.pubKey)
        )
        .accounts({
          lp: lpAb.publicKey,
          vault: vaultAb,
          burnRequest: bReq,
          globalState,
        }),
      [lpAb]
    );
    const bReqProposed = await program.account.burnRequest.fetch(bReq);
    await waitChainTime(conn, Number(bReqProposed.deadline.toString()) + 11);
    await rpcWithCu(
      program.methods.abandonProposedBurn().accounts({
        caller: lpAb.publicKey,
        vault: vaultAb,
        globalState,
        burnRequest: bReq,
        systemProgram: SystemProgram.programId,
      }),
      [lpAb]
    );

    const vAfterAbandon = await program.account.vault.fetch(vaultAb);
    assert.equal(
      vAfterAbandon.abandonedBurnDebt.toString(),
      burnHalf.toString(),
      "F2: abandon_proposed_burn must track abandoned_burn_debt"
    );

    // Raise threshold so vaultAb becomes kickable while holding 0.1 circulating + 0.1 abandoned debt.
    await program.methods
      .setThreshold(new BN((250_000_000_000n).toString()))
      .accounts({ lp: lpAb.publicKey, vault: vaultAb })
      .signers([lpAb])
      .rpc();

    const keeperCollAta2 = collateralAta(collateralMint, keeper.publicKey);
    await mintTo(conn, admin, collateralMint, keeperCollAta2, admin, 5_000_000_000n, [], undefined, TOKEN_PROGRAM_ID);
    const aucAb = auctionOf(vaultAb);
    await rpcWithCu(
      program.methods.kick().accounts({
        kicker: keeper.publicKey,
        vault: vaultAb,
        auction: aucAb,
        collateralMint,
        kickerCollateralAta: keeperCollAta2,
        kickerPendingReturns: pendingOf(keeper.publicKey),
        bondEscrow: bondOf(vaultAb),
        globalState,
        marketPool,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }),
      [keeper]
    );
    const aucAbState = await program.account.auction.fetch(aucAb);
    // Wait out grace + open delay (test-lifecycle: 10s + 5s)
    await waitChainTime(conn, Number(aucAbState.kickTime.toString()) + 16);
    await rpcWithCu(
      program.methods.openAuction().accounts({
        caller: keeper.publicKey,
        vault: vaultAb,
        auction: aucAb,
      }),
      [keeper]
    );
    const aucAbOpen = await program.account.auction.fetch(aucAb);
    await waitChainTime(conn, Number(aucAbOpen.openTime.toString()) + 12);

    // holderAb holds ONLY the remaining 0.1 wsXMR circulating supply (half of vault debt).
    // Pre-F2 this deadlocked with InsufficientFunds; post-F2 bid() clears the 0.1 circulating
    // share and leaves the 0.1 abandoned liability + pro-rata collateral intact on vaultAb.
    await rpcWithCu(
      program.methods.bid(new BN(burnHalf.toString())).accounts({
        bidder: holderAb.publicKey,
        vault: vaultAb,
        auction: aucAb,
        collateralMint,
        kickerPendingReturns: pendingOf(keeper.publicKey),
        programCollateralPool: programCollateralVault,
        bidderCollateralAta: holderAbCollAta,
        bondEscrow: bondOf(vaultAb),
        globalState,
        wsxmrMint,
        bidderWsxmrAta: holderAbWsxmrAta,
        vaultCollateralEscrow: vaultAbEscrow,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
      }),
      [holderAb]
    );
    const vAfterBid = await program.account.vault.fetch(vaultAb);
    assert.isFalse(vAfterBid.kickActive, "F2: bid must settle kick without deadlock");
    assert.equal(
      vAfterBid.abandonedBurnDebt.toString(),
      burnHalf.toString(),
      "F2: abandoned_burn_debt must stay intact until late claim or expiry"
    );
    assert.isAbove(
      Number(vAfterBid.normalizedDebt.toString()),
      0,
      "F2: abandoned liability must remain in vault.normalized_debt"
    );
    assert.isAbove(
      Number(vAfterBid.collateralAmount.toString()),
      0,
      "F2: abandoned liability's pro-rata collateral must remain in vault"
    );

    // Now holderAb reclaims the abandoned burn by revealing user_secret.
    await rpcWithCu(
      program.methods.resolveDeclinedProposal(Array.from(bSec.secret)).accounts({
        caller: holderAb.publicKey,
        vault: vaultAb,
        globalState,
        burnRequest: bReq,
        userPendingReturns: pendingOf(holderAb.publicKey),
        wsxmrMint,
        userWsxmrAta: holderAbWsxmrAta,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }),
      [holderAb]
    );
    const vAfterLateClaim = await program.account.vault.fetch(vaultAb);
    assert.equal(
      vAfterLateClaim.abandonedBurnDebt.toString(),
      "0",
      "F2: late claim must clear abandoned_burn_debt"
    );

    // Critical-1 regression (Fourfold audit): burn close instructions are gone
    // entirely — a revealed-secret account can never be closed and reinitialized
    // for LP secret reuse.
    assert.notExists(
      (program.methods as Record<string, unknown>)["closeBurnRequest"],
      "close_burn_request must not exist in the program interface"
    );
    assert.isNotNull(
      await conn.getAccountInfo(bReq),
      "terminal burn request must persist as a permanent nullifier"
    );
  });

  // Isolated-vault fixture used by the acceptance rows that intentionally mutate
  // or empty the shared market pool. Collateral is a test mint, so capital can be
  // sized generously instead of depending on earlier stateful tests.
  const setupIsolatedVault = async (collateralLamports: bigint, burnTimeoutSeconds = 15) => {
    const lpKp = Keypair.generate();
    const holder = Keypair.generate();
    await airdrop(lpKp.publicKey, 8);
    await airdrop(holder.publicKey, 8);
    const lpColl = await createCollAta(collateralMint, lpKp.publicKey);
    const holderColl = await createCollAta(collateralMint, holder.publicKey);
    await mintTo(conn, admin, collateralMint, lpColl, admin, collateralLamports, [], undefined, TOKEN_PROGRAM_ID);
    const lpWs = await createToken2022Ata(wsxmrMint, lpKp.publicKey);
    const holderWs = await createToken2022Ata(wsxmrMint, holder.publicKey);
    await program.methods.initializePendingReturns().accounts({
      owner: holder.publicKey,
      pendingReturns: pendingOf(holder.publicKey),
      systemProgram: SystemProgram.programId,
    }).signers([holder]).rpc();
    const v = vaultOf(lpKp.publicKey);
    const escrow = vaultEscrowOf(v);
    const allow = vaultAllowlistOf(lpKp.publicKey);
    await program.methods.setVaultAllowlist(lpKp.publicKey, true).accounts({
      authority: admin.publicKey,
      globalState,
      vaultAllowlistEntry: allow,
      systemProgram: SystemProgram.programId,
    }).signers([admin]).rpc();
    await program.methods.createVault().accounts({
      lp: lpKp.publicKey,
      vault: v,
      globalState,
      vaultAllowlistEntry: allow,
      collateralMint,
      vaultCollateralEscrow: escrow,
      collateralTokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    }).signers([lpKp]).rpc();
    await program.methods.setThreshold(new BN(MIN_THRESHOLD.toString()))
      .accounts({ lp: lpKp.publicKey, vault: v }).signers([lpKp]).rpc();
    await program.methods.setBurnTimeout(new BN(burnTimeoutSeconds))
      .accounts({ lp: lpKp.publicKey, vault: v }).signers([lpKp]).rpc();
    await program.methods.depositCollateral(new BN(collateralLamports.toString())).accounts({
      kickerPendingReturns: null,
      programCollateralPool: null,
      lp: lpKp.publicKey,
      vault: v,
      globalState,
      marketPool,
      collateralMint,
      lpCollateralAta: lpColl,
      vaultCollateralEscrow: escrow,
      auction: null,
      bondEscrow: null,
      collateralTokenProgram: TOKEN_PROGRAM_ID,
    }).signers([lpKp]).rpc();
    return { lpKp, holder, lpColl, holderColl, lpWs, holderWs, vault: v, escrow, allow };
  };

  const isolatedBurnAccounts = (fx: any, req: PublicKey) => ({
    user: fx.holder.publicKey,
    vault: fx.vault,
    globalState,
    marketPool,
    burnRequest: req,
    userPendingReturns: pendingOf(fx.holder.publicKey),
    wsxmrMint,
    userWsxmrAta: fx.holderWs,
    tokenProgram: TOKEN_2022_PROGRAM_ID,
    systemProgram: SystemProgram.programId,
  });
  const requestIsolatedBurn = async (fx: any, amount: bigint) => {
    const sec = makeSecret();
    const id = burnRequestId(fx.holder.publicKey, fx.vault, amount, newRequestNonce());
    const [req] = findPda([BURN_REQUEST_SEED, fx.holder.publicKey.toBuffer(), id], programId);
    await rpcWithCu(program.methods.requestBurn(
      new BN(amount.toString()), Array.from(sec.commitment), Array.from(sec.pubKey),
      Array.from(sec.pubKey), Array.from(id), 0,
    ).accounts(isolatedBurnAccounts(fx, req)), [fx.holder]);
    return { sec, req };
  };
  const proposeIsolatedBurn = async (fx: any, req: PublicKey) => {
    const lpSec = makeSecret();
    await program.methods.proposeHash(Array.from(lpSec.commitment), Array.from(lpSec.pubKey))
      .accounts({ lp: fx.lpKp.publicKey, vault: fx.vault, burnRequest: req, globalState })
      .signers([fx.lpKp]).rpc();
    return lpSec;
  };
  const settleIsolatedAtMarket = async (fx: any, sec: ReturnType<typeof makeSecret>, req: PublicKey) =>
    rpcWithCu(program.methods.settleDeclinedAtMarket(Array.from(sec.secret)).accounts({
      user: fx.holder.publicKey,
      vault: fx.vault,
      globalState,
      burnRequest: req,
      marketPool,
      userPendingReturns: pendingOf(fx.holder.publicKey),
      collateralMint,
      vaultCollateralEscrow: fx.escrow,
      collateralEscrow: programCollateralVault,
      collateralTokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    }), [fx.holder]);
  const isolatedPendingCollateral = async (fx: any) =>
    BigInt((await program.account.pendingReturns.fetch(pendingOf(fx.holder.publicKey))).collateralAmount.toString());
  const expectedMarketPayout = (amount: bigint, price: bigint, threshold: bigint) => {
    const atMarket = ((amount * price / WSXMR_UNIT) * 9_900n) / 10_000n;
    const cap = amount * threshold / WSXMR_UNIT;
    return atMarket < cap ? atMarket : cap;
  };

  it("acceptance: AMM burn settlement ignores later pumps, survives pool withdrawal, and fails closed with no pool", async function () {
    this.timeout(420000);
    const fx = await setupIsolatedVault(80_000n * COLLATERAL_UNIT, 15);
    await runMint(fx.vault, fx.lpKp, fx.holder, fx.holder, WSXMR_UNIT / 2n, newRequestNonce());
    const amount = WSXMR_UNIT / 10n;

    // Build both settlement cases while the pool is healthy, then pump spot and
    // hold it through the burn deadline (longer than every local TWAP window).
    const pumped = await requestIsolatedBurn(fx, amount);
    await proposeIsolatedBurn(fx, pumped.req);
    const emptied = await requestIsolatedBurn(fx, amount);
    await proposeIsolatedBurn(fx, emptied.req);
    const pumpedReq = await program.account.burnRequest.fetch(pumped.req);
    const emptiedReq = await program.account.burnRequest.fetch(emptied.req);
    const pumpedExpected = expectedMarketPayout(
      amount,
      BigInt(pumpedReq.ammPriceAtRequest.toString()),
      BigInt(pumpedReq.thresholdAtRequest.toString()),
    );
    const emptiedExpected = expectedMarketPayout(
      amount,
      BigInt(emptiedReq.ammPriceAtRequest.toString()),
      BigInt(emptiedReq.thresholdAtRequest.toString()),
    );
    assert.isAbove(Number(pumpedReq.ammPriceAtRequest.toString()), 0, "healthy pool must save a settlement price");

    const poolBeforePump = await program.account.marketPool.fetch(marketPool);
    const pumpInput = BigInt(poolBeforePump.collateralReserve.toString()) * 7n + COLLATERAL_UNIT;
    await mintTo(conn, admin, collateralMint, userCollAta, admin, pumpInput, [], undefined, TOKEN_PROGRAM_ID);
    await rpcWithCu(program.methods.swap(true, new BN(pumpInput.toString()), new BN(1)).accounts({
      user: user.publicKey,
      globalState,
      marketPool,
      collateralMint,
      wsxmrMint,
      marketCollateralVault,
      marketWsxmrVault,
      userCollateralAta: userCollAta,
      userWsxmrAta,
      collateralTokenProgram: TOKEN_PROGRAM_ID,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
    }), [user]);

    const deadline = Math.max(Number(pumpedReq.deadline.toString()), Number(emptiedReq.deadline.toString()));
    await waitChainTime(conn, deadline + 1);

    // A higher later print cannot help the user or hurt the LP: the payout is
    // still min(request-time, current), so it equals the request-time quote.
    let before = await isolatedPendingCollateral(fx);
    await settleIsolatedAtMarket(fx, pumped.sec, pumped.req);
    assert.equal(((await isolatedPendingCollateral(fx)) - before).toString(), pumpedExpected.toString(), "post-request pump must not change the settlement");

    // Empty every co-LP position. The second request's saved price must still
    // settle it: withdrawing liquidity cannot cancel the requester's exit.
    const positions = await program.account.coLpPosition.all();
    const activePositions = positions.filter((row: any) => row.account.active);
    const known = [lp, lp2, lp3, lp4, user, bidder, keeper];
    for (const row of activePositions) {
      const pos = row.account;
      const signer = known.find((kp) => kp.publicKey.equals(pos.user));
      if (!signer) throw new Error(`no test key for active co-LP user ${pos.user.toBase58()}`);
      const posVault = await program.account.vault.fetch(pos.vault);
      const directLpPosition = pos.user.equals(posVault.lpAddress);
      await rpcWithCu(program.methods.unwindCoLp().accounts({
        caller: signer.publicKey,
        vault: pos.vault,
        globalState,
        marketPool,
        coLpPosition: row.publicKey,
        collateralMint,
        wsxmrMint,
        vaultCollateralEscrow: vaultEscrowOf(pos.vault),
        marketCollateralVault,
        marketWsxmrVault,
        userCollateralAta: collateralAta(collateralMint, pos.user),
        userWsxmrAta: wsxmrAta(pos.user),
        lpWsxmrAta: directLpPosition ? null : wsxmrAta(posVault.lpAddress),
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
      }), [signer]);
    }
    const emptyPool = await program.account.marketPool.fetch(marketPool);
    assert.equal(emptyPool.totalShares.toString(), "0", "all co-LP shares must be unwound");

    before = await isolatedPendingCollateral(fx);
    await settleIsolatedAtMarket(fx, emptied.sec, emptied.req);
    assert.equal(((await isolatedPendingCollateral(fx)) - before).toString(), emptiedExpected.toString(), "emptying the pool must not erase the request-time settlement price");

    // Let at least a little empty-pool time accrue, then a new request records
    // no market price. Collateral settlement must fail closed while the wsXMR
    // refund remains available.
    await waitChainTime(conn, (await chainNow(conn)) + 3);
    const noPool = await requestIsolatedBurn(fx, amount);
    await proposeIsolatedBurn(fx, noPool.req);
    const noPoolReq = await program.account.burnRequest.fetch(noPool.req);
    assert.equal(noPoolReq.ammPriceAtRequest.toString(), "0", "empty pool must record zero settlement price");
    await waitChainTime(conn, Number(noPoolReq.deadline.toString()) + 1);
    await expectReject(
      settleIsolatedAtMarket(fx, noPool.sec, noPool.req),
      "MarketNotActive",
    );
    const balBefore = (await getAccount(conn, fx.holderWs, undefined, TOKEN_2022_PROGRAM_ID)).amount;
    await rpcWithCu(program.methods.resolveDeclinedProposal(Array.from(noPool.sec.secret)).accounts({
      caller: fx.holder.publicKey,
      vault: fx.vault,
      globalState,
      burnRequest: noPool.req,
      wsxmrMint,
      userWsxmrAta: fx.holderWs,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    }), [fx.holder]);
    const balAfter = (await getAccount(conn, fx.holderWs, undefined, TOKEN_2022_PROGRAM_ID)).amount;
    assert.equal((balAfter - balBefore).toString(), amount.toString(), "wsXMR refund must remain available without a pool");
  });

  it("acceptance: debt-share burn minimum leaves a slot usable by another holder", async function () {
    this.timeout(300000);
    const fx = await setupIsolatedVault(30n * COLLATERAL_UNIT, 15);
    const other = Keypair.generate();
    await airdrop(other.publicKey, 3);
    const otherWs = await createToken2022Ata(wsxmrMint, other.publicKey);
    await program.methods.initializePendingReturns().accounts({
      owner: other.publicKey,
      pendingReturns: pendingOf(other.publicKey),
      systemProgram: SystemProgram.programId,
    }).signers([other]).rpc();

    // 0.5 wsXMR debt makes the debt/50 minimum exactly 0.01 wsXMR. The first
    // holder receives 97% of supply and the second holder 3%.
    await runMint(fx.vault, fx.lpKp, fx.holder, fx.holder, WSXMR_UNIT / 2n, newRequestNonce());
    const otherShare = 1_500_000n;
    const { createTransferInstruction } = await import("@solana/spl-token");
    await provider.sendAndConfirm(new anchor.web3.Transaction().add(
      createTransferInstruction(fx.holderWs, otherWs, fx.holder.publicKey, otherShare, [], TOKEN_2022_PROGRAM_ID),
    ), [fx.holder]);

    const vDebt = await program.account.vault.fetch(fx.vault);
    const gsDebt = await program.account.globalState.fetch(globalState);
    const actualDebt = BigInt(vDebt.normalizedDebt.toString()) * BigInt(gsDebt.globalDebtIndex.toString()) / 1_000_000_000_000_000_000n;
    const shareMinimum = actualDebt / 50n;
    const amount = shareMinimum > 1_000_000n ? shareMinimum : 1_000_000n;
    for (let i = 0; i < 48; i++) {
      await requestIsolatedBurn(fx, amount);
    }
    let v = await program.account.vault.fetch(fx.vault);
    assert.equal(v.activeBurnCount.toString(), "48", "97% holder can occupy exactly 48 minimum-size slots");

    // A holder of the remaining supply can still use the scarce-slot mechanism.
    const sec = makeSecret();
    const id = burnRequestId(other.publicKey, fx.vault, amount, newRequestNonce());
    const [req] = findPda([BURN_REQUEST_SEED, other.publicKey.toBuffer(), id], programId);
    await rpcWithCu(program.methods.requestBurn(
      new BN(amount.toString()), Array.from(sec.commitment), Array.from(sec.pubKey),
      Array.from(sec.pubKey), Array.from(id), 0,
    ).accounts({
      user: other.publicKey,
      vault: fx.vault,
      globalState,
      marketPool,
      burnRequest: req,
      userPendingReturns: pendingOf(other.publicKey),
      wsxmrMint,
      userWsxmrAta: otherWs,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    }), [other]);
    v = await program.account.vault.fetch(fx.vault);
    assert.equal(v.activeBurnCount.toString(), "49", "small holder must still be able to burn");
  });

  it("acceptance: expiring the last abandoned burn lifts a freeze and permits full vault wind-down", async function () {
    this.timeout(360000);
    const ABANDONED_WINDOW = 120; // test-lifecycle override; production is 30 days
    const fx = await setupIsolatedVault(40n * COLLATERAL_UNIT, 10);
    await runMint(fx.vault, fx.lpKp, fx.holder, fx.holder, WSXMR_UNIT / 5n, newRequestNonce()); // 0.2 wsXMR total

    // Turn half the debt into an abandoned proposal. The other half remains
    // circulating so the LP can repay it before the abandoned claim expires.
    const burnAmount = WSXMR_UNIT / 10n;
    const burn = await requestIsolatedBurn(fx, burnAmount);
    await proposeIsolatedBurn(fx, burn.req);
    const proposed = await program.account.burnRequest.fetch(burn.req);
    await waitChainTime(conn, Number(proposed.deadline.toString()) + 11);
    await rpcWithCu(program.methods.abandonProposedBurn().accounts({
      caller: fx.lpKp.publicKey,
      vault: fx.vault,
      globalState,
      burnRequest: burn.req,
      systemProgram: SystemProgram.programId,
    }), [fx.lpKp]);

    // Make the vault objectively underbacked, kick it, and allow the auction to
    // expire inconclusively, which freezes the vault while the abandoned debt remains.
    await program.methods.setThreshold(new BN((1_000_000n * COLLATERAL_UNIT).toString()))
      .accounts({ lp: fx.lpKp.publicKey, vault: fx.vault }).signers([fx.lpKp]).rpc();
    const auc = auctionOf(fx.vault);
    await rpcWithCu(program.methods.kick().accounts({
      kicker: keeper.publicKey,
      vault: fx.vault,
      auction: auc,
      collateralMint,
      kickerCollateralAta: keeperCollAta,
      kickerPendingReturns: pendingOf(keeper.publicKey),
      bondEscrow: bondOf(fx.vault),
      globalState,
      marketPool,
      collateralTokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    }), [keeper]);
    const kicked = await program.account.auction.fetch(auc);
    await waitChainTime(conn, Number(kicked.kickTime.toString()) + 16);
    await rpcWithCu(program.methods.openAuction().accounts({
      caller: keeper.publicKey,
      vault: fx.vault,
      auction: auc,
    }), [keeper]);
    const opened = await program.account.auction.fetch(auc);
    await waitChainTime(conn, Number(opened.auctionEnd.toString()) + 1);
    await rpcWithCu(program.methods.resolveKick().accounts({
      caller: keeper.publicKey,
      vault: fx.vault,
      auction: auc,
      collateralMint,
      bondEscrow: bondOf(fx.vault),
      vaultCollateralEscrow: fx.escrow,
      kickerPendingReturns: pendingOf(keeper.publicKey),
      programCollateralPool: programCollateralVault,
      globalState,
      collateralTokenProgram: TOKEN_PROGRAM_ID,
    }), [keeper]);
    const frozen = await program.account.vault.fetch(fx.vault);
    assert.isTrue(frozen.frozen, "expired inconclusive auction must freeze the vault");

    // Repay every non-abandoned obligation. repay_debt deliberately excludes
    // abandoned burn debt, so exactly that last liability remains.
    const { createTransferInstruction } = await import("@solana/spl-token");
    const remaining = WSXMR_UNIT / 10n;
    await provider.sendAndConfirm(new anchor.web3.Transaction().add(
      createTransferInstruction(fx.holderWs, fx.lpWs, fx.holder.publicKey, remaining, [], TOKEN_2022_PROGRAM_ID),
    ), [fx.holder]);
    await rpcWithCu(program.methods.repayDebt(new BN(remaining.toString())).accounts({
      lp: fx.lpKp.publicKey,
      vault: fx.vault,
      globalState,
      marketPool,
      wsxmrMint,
      lpWsxmrAta: fx.lpWs,
      auction: null,
      bondEscrow: null,
      kickerPendingReturns: null,
      programCollateralPool: null,
      vaultCollateralEscrow: null,
      collateralMint: null,
      collateralTokenProgram: null,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
    }), [fx.lpKp]);

    // After the test-lifecycle claim window, permissionless expiry extinguishes
    // the abandoned debt. Since it is the last debt, the freeze must lift.
    await waitChainTime(conn, Number(proposed.deadline.toString()) + ABANDONED_WINDOW + 5);
    await rpcWithCu(program.methods.expireAbandonedBurn().accounts({
      caller: keeper.publicKey,
      vault: fx.vault,
      globalState,
      burnRequest: burn.req,
      systemProgram: SystemProgram.programId,
    }), [keeper]);
    const unfrozen = await program.account.vault.fetch(fx.vault);
    assert.equal(unfrozen.normalizedDebt.toString(), "0", "expiry must extinguish the last abandoned debt");
    assert.isFalse(unfrozen.frozen, "expiring the last debt must lift the freeze");

    // With no debt, lock or in-flight request left, the LP can withdraw every
    // collateral unit and deactivate the permanent vault PDA.
    const collateralLeft = BigInt(unfrozen.collateralAmount.toString());
    assert.isAbove(Number(collateralLeft), 0);
    await rpcWithCu(program.methods.withdrawCollateral(new BN(collateralLeft.toString())).accounts({
      lp: fx.lpKp.publicKey,
      vault: fx.vault,
      globalState,
      marketPool,
      collateralMint,
      lpCollateralAta: fx.lpColl,
      vaultCollateralEscrow: fx.escrow,
      collateralTokenProgram: TOKEN_PROGRAM_ID,
    }), [fx.lpKp]);
    await program.methods.deactivateVault().accounts({
      lp: fx.lpKp.publicKey,
      vault: fx.vault,
      globalState,
    }).signers([fx.lpKp]).rpc();
    const done = await program.account.vault.fetch(fx.vault);
    assert.isFalse(done.active, "wound-down vault must deactivate");
    assert.equal(done.collateralAmount.toString(), "0");
  });


  it("regression: permissionless abandon unblocks a kick stuck on a dead-user proposed burn", async function () {
    this.timeout(300000);
    const fx = await setupIsolatedVault(40n * COLLATERAL_UNIT, 10);
    await runMint(fx.vault, fx.lpKp, fx.holder, fx.holder, WSXMR_UNIT / 2n, newRequestNonce());

    // LP proposes; user never confirms or resolves — the burn is stuck Proposed.
    const burnAmount = WSXMR_UNIT / 10n;
    const burn = await requestIsolatedBurn(fx, burnAmount);
    await proposeIsolatedBurn(fx, burn.req);
    const proposed = await program.account.burnRequest.fetch(burn.req);
    const totalLock = BigInt(proposed.lockedCollateral.toString()) + BigInt(proposed.rewardCollateral.toString());
    const lockedAtKick = BigInt((await program.account.vault.fetch(fx.vault)).lockedCollateral.toString());
    assert.equal(lockedAtKick, totalLock, "only the burn lock is outstanding");

    // Make the vault objectively underbacked and kick it. The nonce bump means
    // resolve_burn_for_auction can never clear the pre-kick burn.
    await program.methods.setThreshold(new BN((1_000_000n * COLLATERAL_UNIT).toString()))
      .accounts({ lp: fx.lpKp.publicKey, vault: fx.vault }).signers([fx.lpKp]).rpc();
    const auc = auctionOf(fx.vault);
    await rpcWithCu(program.methods.kick().accounts({
      kicker: keeper.publicKey,
      vault: fx.vault,
      auction: auc,
      collateralMint,
      kickerCollateralAta: keeperCollAta,
      kickerPendingReturns: pendingOf(keeper.publicKey),
      bondEscrow: bondOf(fx.vault),
      globalState,
      marketPool,
      collateralTokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    }), [keeper]);

    // A stranger — neither LP nor burn requester — abandons after the choice window.
    const stranger = Keypair.generate();
    await airdrop(stranger.publicKey, 1);
    await waitChainTime(conn, Number(proposed.deadline.toString()) + 11);
    await rpcWithCu(program.methods.abandonProposedBurn().accounts({
      caller: stranger.publicKey,
      vault: fx.vault,
      globalState,
      burnRequest: burn.req,
      systemProgram: SystemProgram.programId,
    }), [stranger]);
    const vAfter = await program.account.vault.fetch(fx.vault);
    assert.equal(vAfter.activeBurnCount.toString(), "0", "permissionless abandon must clear the slot");
    assert.equal(vAfter.lockedCollateral.toString(), "0", "lock must release despite the nonce bump");
    const brAfter = await program.account.burnRequest.fetch(burn.req);
    assert.isTrue(brAfter.abandoned, "burn must be marked abandoned");
    assert.equal(Object.keys(brAfter.status)[0], "cancelled");

    // The kick is unblocked: after grace the auction can open.
    const kicked = await program.account.auction.fetch(auc);
    await waitChainTime(conn, Number(kicked.kickTime.toString()) + 16);
    await rpcWithCu(program.methods.openAuction().accounts({
      caller: keeper.publicKey,
      vault: fx.vault,
      auction: auc,
    }), [keeper]);
    const opened = await program.account.auction.fetch(auc);
    assert.isTrue(opened.auctionOpened, "auction must open once the stuck burn is cleared");
  });

  it("regression: abort of a pre-kick burn during the kick grace fully releases the lock", async function () {
    this.timeout(240000);
    const fx = await setupIsolatedVault(40n * COLLATERAL_UNIT, 10);
    await runMint(fx.vault, fx.lpKp, fx.holder, fx.holder, WSXMR_UNIT / 2n, newRequestNonce());

    // A burn that stays Requested (never proposed).
    const burnAmount = WSXMR_UNIT / 10n;
    const burn = await requestIsolatedBurn(fx, burnAmount);
    const req0 = await program.account.burnRequest.fetch(burn.req);
    const totalLock = BigInt(req0.lockedCollateral.toString()) + BigInt(req0.rewardCollateral.toString());
    assert.equal(
      (await program.account.vault.fetch(fx.vault)).lockedCollateral.toString(),
      totalLock.toString(),
      "only the burn lock is outstanding"
    );

    // Kick: the liquidation nonce does NOT bump here (it bumps at open_auction,
    // which requires active_burn_count == 0 — so a live burn can never sit on
    // a stale nonce). The refund path must still release the lock in full.
    await program.methods.setThreshold(new BN((1_000_000n * COLLATERAL_UNIT).toString()))
      .accounts({ lp: fx.lpKp.publicKey, vault: fx.vault }).signers([fx.lpKp]).rpc();
    const auc = auctionOf(fx.vault);
    await rpcWithCu(program.methods.kick().accounts({
      kicker: keeper.publicKey,
      vault: fx.vault,
      auction: auc,
      collateralMint,
      kickerCollateralAta: keeperCollAta,
      kickerPendingReturns: pendingOf(keeper.publicKey),
      bondEscrow: bondOf(fx.vault),
      globalState,
      marketPool,
      collateralTokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    }), [keeper]);
    const vKicked = await program.account.vault.fetch(fx.vault);
    assert.equal(
      vKicked.liquidationNonce.toString(),
      req0.vaultLiquidationNonce.toString(),
      "kick itself must not bump the nonce — only open_auction/absorb do"
    );

    // The requester aborts mid-kick: wsXMR refund AND full lock release.
    await waitChainTime(conn, Number(req0.deadline.toString()) + 1);
    await rpcWithCu(program.methods.abortBurn().accounts({
      caller: fx.holder.publicKey,
      vault: fx.vault,
      globalState,
      burnRequest: burn.req,
      wsxmrMint,
      userWsxmrAta: fx.holderWs,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    }), [fx.holder]);
    const vAfter = await program.account.vault.fetch(fx.vault);
    assert.equal(vAfter.lockedCollateral.toString(), "0", "locked collateral must fully release");
    assert.equal(vAfter.burnLockedCollateral.toString(), "0", "burn-lock tracker must fully release");
    assert.equal(vAfter.activeBurnCount.toString(), "0");
  });

});