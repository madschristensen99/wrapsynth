import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { JsonRpcClient, anchorDiscriminator, base58Encode, i64le, u128le, u32le, u64le } from './rpc.js';

export const DEVNET_GENESIS_HASH = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
export const MAINNET_GENESIS_HASH = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';

export interface DevnetSnapshotOptions {
  rpcUrl: string;
  programId: string;
  outFile?: string;
}

function decodeGlobal(data: Buffer): Record<string, unknown> | null {
  if (data.length < 248) return null;
  return {
    authority: base58Encode(data.subarray(8, 40)),
    wsxmrMint: base58Encode(data.subarray(40, 72)),
    collateralMint: base58Encode(data.subarray(72, 104)),
    marketPool: base58Encode(data.subarray(136, 168)),
    globalTotalDebtRaw: u64le(data, 168).toString(),
    globalDebtIndexRaw: u64le(data, 176).toString(),
    globalPendingCollateralRaw: u64le(data, 184).toString(),
    globalPendingSolRaw: u64le(data, 192).toString(),
    globalBadDebtRaw: u64le(data, 200).toString(),
    globalPendingBurnDebtRaw: u64le(data, 208).toString(),
    vaultCount: u64le(data, 224).toString(),
    allowlistDisableAfter: i64le(data, 232).toString(),
    vaultAllowlistEnabled: data[241],
  };
}

function decodeMarket(data: Buffer): Record<string, unknown> | null {
  if (data.length < 1798) return null;
  return {
    collateralMint: base58Encode(data.subarray(8, 40)),
    wsxmrMint: base58Encode(data.subarray(40, 72)),
    collateralReserveRaw: u64le(data, 168).toString(),
    wsxmrReserveRaw: u64le(data, 176).toString(),
    totalShares: u128le(data, 184).toString(),
    protocolCoLpShares: u128le(data, 200).toString(),
    createdAt: i64le(data, 216).toString(),
    lastUpdate: i64le(data, 224).toString(),
    bucketWidthSeconds: i64le(data, 232).toString(),
    twapWindowsSeconds: [u32le(data, 240), u32le(data, 244), u32le(data, 248)],
    minLiquidityShares: u128le(data, 252).toString(),
    minDepthValueRaw: u64le(data, 268).toString(),
    externalCoLpCredit: u128le(data, 1685).toString(),
    bootstrapDebtCapRaw: u64le(data, 1701).toString(),
    bootstrapVaultDebtCapRaw: u64le(data, 1709).toString(),
    pendingMintDebtRaw: u64le(data, 1717).toString(),
    collateralFeeIndex: u128le(data, 1725).toString(),
    wsxmrFeeIndex: u128le(data, 1741).toString(),
    collateralFeesUnclaimedRaw: u64le(data, 1757).toString(),
    wsxmrFeesUnclaimedRaw: u64le(data, 1765).toString(),
    lastSwapSlot: u64le(data, 1773).toString(),
    oracleEnabled: data[1781],
    bootstrapCapsConfigured: data[1782],
    pendingBootstrapDebtCapRaw: u64le(data, 1783).toString(),
    pendingBootstrapVaultDebtCapRaw: u64le(data, 1791).toString(),
    bootstrapCapUpdateAfter: i64le(data, 1799).toString(),
    oracleEnableAfter: i64le(data, 1807).toString(),
    oraclePriceReference: u128le(data, 1815).toString(),
    note: 'Offsets follow the current source-tree MarketPool field order; verify against a fresh deployment before relying on them.',
  };
}

function decodeVault(data: Buffer): Record<string, unknown> | null {
  if (data.length < 120) return null;
  return {
    lpAddress: base58Encode(data.subarray(8, 40)),
    collateralAmountRaw: u64le(data, 40).toString(),
    lockedCollateralRaw: u64le(data, 48).toString(),
    burnLockedCollateralRaw: u64le(data, 56).toString(),
    normalizedDebtRaw: u64le(data, 64).toString(),
    pendingDebtRaw: u64le(data, 72).toString(),
    pendingBurnDebtRaw: u64le(data, 80).toString(),
    abandonedBurnDebtRaw: u64le(data, 88).toString(),
    thresholdRaw: u128le(data, 96).toString(),
    maxMintWsXmrRaw: u64le(data, 112).toString(),
    mintFeeBps: data.length >= 130 ? data.readUInt16LE(128) : 0,
    burnRewardBps: data.length >= 132 ? data.readUInt16LE(130) : 0,
    activeBurnCount: u32le(data, 156),
    pendingMintCount: u32le(data, 160),
    mintTimeoutSeconds: i64le(data, 164).toString(),
    burnTimeoutSeconds: i64le(data, 172).toString(),
    deployedCollateralRaw: u64le(data, 1208).toString(),
    deployedWsXmrRaw: u64le(data, 1216).toString(),
    coLpShares: u128le(data, 1224).toString(),
    kickActive: data[1242],
    frozen: data[1243],
    active: data[1261],
  };
}

async function getAccountBuffer(rpc: JsonRpcClient, pubkey: string): Promise<Buffer | null> {
  const a = await rpc.call<any>('getAccountInfo', [pubkey, { encoding: 'base64', commitment: 'confirmed' }]);
  if (!a?.value?.data?.[0]) return null;
  return Buffer.from(a.value.data[0], 'base64');
}

export async function devnetSnapshot(opts: DevnetSnapshotOptions): Promise<Record<string, unknown>> {
  const rpc = new JsonRpcClient(opts.rpcUrl);
  const genesis = await rpc.call<string>('getGenesisHash');
  if (genesis === MAINNET_GENESIS_HASH) throw new Error('refusing mainnet-beta genesis hash');
  if (genesis !== DEVNET_GENESIS_HASH) throw new Error(`refusing unknown cluster genesis hash ${genesis}`);
  const slot = await rpc.call<number>('getSlot', [{ commitment: 'confirmed' }]);
  const blockTime = await rpc.call<number | null>('getBlockTime', [slot]).catch(() => null);
  const program = await rpc.call<any>('getAccountInfo', [opts.programId, { encoding: 'base64' }]);
  if (!program?.value) throw new Error(`program ${opts.programId} not found`);
  // Upgradeable-loader executable account layout: u32 Program variant followed
  // by the ProgramData pubkey. ProgramData then stores u32 enum, u64 slot,
  // option byte + optional authority pubkey, followed by executable bytes.
  let programDataInfo: Record<string, unknown> | string = 'UNAVAILABLE';
  try {
    const pdata = Buffer.from(program.value.data?.[0] ?? '', 'base64');
    if (pdata.length >= 36 && pdata.readUInt32LE(0) === 2) {
      const programDataAddress = base58Encode(pdata.subarray(4, 36));
      const pd = await getAccountBuffer(rpc, programDataAddress);
      if (pd && pd.length > 45) {
        const executableBytes = pd.subarray(45);
        programDataInfo = {
          address: programDataAddress,
          slot: u64le(pd, 4).toString(),
          upgradeAuthorityPresent: pd[12] === 1,
          upgradeAuthority: pd[12] === 1 && pd.length >= 45 ? base58Encode(pd.subarray(13, 45)) : null,
          executableBytesLength: executableBytes.length,
          executableSha256: crypto.createHash('sha256').update(executableBytes).digest('hex'),
        };
      } else {
        programDataInfo = { address: programDataAddress, error: 'ProgramData account unavailable or too short' };
      }
    }
  } catch (e) {
    programDataInfo = { error: `ProgramData decode failed: ${(e as Error).message}` };
  }
  const globalDisc = anchorDiscriminator('GlobalState');
  const marketDisc = anchorDiscriminator('MarketPool');
  const vaultDisc = anchorDiscriminator('Vault');
  const burnDisc = anchorDiscriminator('BurnRequest');
  const mintDisc = anchorDiscriminator('MintRequest');
  const colpReqDisc = anchorDiscriminator('CoLPRequest');
  const colpPosDisc = anchorDiscriminator('CoLPPosition');
  const pendingDisc = anchorDiscriminator('PendingReturns');
  const auctionDisc = anchorDiscriminator('Auction');
  const incomplete: string[] = [];
  let global: Record<string, unknown> | null = null;
  let market: Record<string, unknown> | null = null;
  let vaults: Array<Record<string, unknown>> = [];
  const requests = {
    burnRequests: { count: 0, activeCount: 0, wsxmrAmountRaw: 0n, lockedCollateralRaw: 0n, statuses: {} as Record<string, number> },
    mintRequests: { count: 0, activeCount: 0, wsxmrAmountRaw: 0n, lockedCollateralRaw: 0n, statuses: {} as Record<string, number> },
    coLpRequests: { count: 0, activeCount: 0, wsxmrAmountRaw: 0n, statuses: {} as Record<string, number> },
    coLpPositions: { count: 0, activeCount: 0, liquidityShares: 0n, collateralOriginalRaw: 0n, wsxmrOriginalRaw: 0n, oracleCreditShares: 0n },
    pendingReturns: { count: 0, collateralAmountRaw: 0n, solAmountRaw: 0n },
    auctions: { count: 0, activeCount: 0, bondRaw: 0n, offeredCollateralRaw: 0n },
  };
  try {
    const accounts = await rpc.call<any[]>('getProgramAccounts', [opts.programId, { encoding: 'base64', commitment: 'confirmed', dataSlice: { offset: 0, length: 2048 } }]);
    for (const row of accounts ?? []) {
      const data = Buffer.from(row.account.data[0], 'base64');
      const disc = data.subarray(0, 8);
      if (disc.equals(globalDisc)) global = decodeGlobal(data);
      else if (disc.equals(marketDisc)) market = decodeMarket(data);
      else if (disc.equals(vaultDisc)) {
        const v = decodeVault(data);
        if (v) vaults.push({ pubkey: row.pubkey, ...v });
      } else if (disc.equals(burnDisc) && data.length >= 443) {
        const r = requests.burnRequests; r.count++;
        const status = data[441]; r.statuses[String(status)] = (r.statuses[String(status)] ?? 0) + 1;
        const active = status >= 1 && status <= 3;
        if (active) { r.activeCount++; r.wsxmrAmountRaw += u64le(data, 104); r.lockedCollateralRaw += u64le(data, 120) + u64le(data, 128); }
      } else if (disc.equals(mintDisc) && data.length >= 400) {
        const r = requests.mintRequests; r.count++;
        // Mint status is near the end of the serialized struct; because trailing
        // account padding exists, derive using the documented field layout.
        const status = data[408]; r.statuses[String(status)] = (r.statuses[String(status)] ?? 0) + 1;
        const active = status >= 1 && status <= 4;
        if (active) { r.activeCount++; r.wsxmrAmountRaw += u64le(data, 144); r.lockedCollateralRaw += u64le(data, 336); }
      } else if (disc.equals(colpReqDisc) && data.length >= 138) {
        const r = requests.coLpRequests; r.count++;
        const status = data[136]; r.statuses[String(status)] = (r.statuses[String(status)] ?? 0) + 1;
        if (status === 1) { r.activeCount++; r.wsxmrAmountRaw += u64le(data, 104); }
      } else if (disc.equals(colpPosDisc) && data.length >= 137) {
        const r = requests.coLpPositions; r.count++;
        const active = data[120] === 1;
        if (active) {
          r.activeCount++; r.collateralOriginalRaw += u64le(data, 72); r.wsxmrOriginalRaw += u64le(data, 80); r.liquidityShares += u128le(data, 88); r.oracleCreditShares += u128le(data, 122);
        }
      } else if (disc.equals(pendingDisc) && data.length >= 57) {
        const r = requests.pendingReturns; r.count++; r.collateralAmountRaw += u64le(data, 40); r.solAmountRaw += u64le(data, 48);
      } else if (disc.equals(auctionDisc) && data.length >= 116) {
        const r = requests.auctions; r.count++;
        const active = data[113] === 1;
        if (active) { r.activeCount++; r.bondRaw += u64le(data, 72); r.offeredCollateralRaw += u64le(data, 104); }
      }
    }
    if (!global) incomplete.push('GlobalState not found or dataSlice too small');
    if (!market) incomplete.push('MarketPool not found or dataSlice too small');
  } catch (e) {
    incomplete.push(`getProgramAccounts scan failed: ${(e as Error).message}`);
  }
  const aggregateDebt = vaults.reduce((a, v) => a + BigInt(String((v as any).normalizedDebtRaw ?? '0')), 0n);
  const aggregateCollateral = vaults.reduce((a, v) => a + BigInt(String((v as any).collateralAmountRaw ?? '0')), 0n);
  const snapshot = {
    type: 'wrapsynth-devnet-readonly-snapshot',
    createdAt: new Date().toISOString(),
    cluster: 'devnet',
    genesisHash: genesis,
    expectedGenesisHash: DEVNET_GENESIS_HASH,
    slot,
    blockTime,
    rpcUrl: opts.rpcUrl,
    programId: opts.programId,
    programAccount: {
      executable: program.value.executable,
      lamports: program.value.lamports,
      owner: program.value.owner,
      dataLength: program.value.data?.[0] ? Buffer.from(program.value.data[0], 'base64').length : undefined,
      programDataInfo,
    },
    globalState: global,
    marketPool: market,
    vaultCountDiscovered: vaults.length,
    vaults,
    aggregateVaultNormalizedDebtRaw: aggregateDebt.toString(),
    aggregateVaultIdleCollateralRaw: aggregateCollateral.toString(),
    pendingRequests: {
      burnRequests: { ...requests.burnRequests, wsxmrAmountRaw: requests.burnRequests.wsxmrAmountRaw.toString(), lockedCollateralRaw: requests.burnRequests.lockedCollateralRaw.toString() },
      mintRequests: { ...requests.mintRequests, wsxmrAmountRaw: requests.mintRequests.wsxmrAmountRaw.toString(), lockedCollateralRaw: requests.mintRequests.lockedCollateralRaw.toString(), warning: 'mint status offset is layout-sensitive; verify before operational reliance' },
      coLpRequests: { ...requests.coLpRequests, wsxmrAmountRaw: requests.coLpRequests.wsxmrAmountRaw.toString() },
    },
    coLpPositions: { ...requests.coLpPositions, liquidityShares: requests.coLpPositions.liquidityShares.toString(), collateralOriginalRaw: requests.coLpPositions.collateralOriginalRaw.toString(), wsxmrOriginalRaw: requests.coLpPositions.wsxmrOriginalRaw.toString(), oracleCreditShares: requests.coLpPositions.oracleCreditShares.toString() },
    pendingCollateralReturns: { ...requests.pendingReturns, collateralAmountRaw: requests.pendingReturns.collateralAmountRaw.toString(), solAmountRaw: requests.pendingReturns.solAmountRaw.toString() },
    auctions: { ...requests.auctions, bondRaw: requests.auctions.bondRaw.toString(), offeredCollateralRaw: requests.auctions.offeredCollateralRaw.toString() },
    completeness: incomplete.length ? 'INCOMPLETE' : 'PARTIAL — core accounts and fixed-layout request accounts scanned; hidden LP/keeper/XMR inventory is not inferable',
    incompleteReasons: incomplete,
    sensitiveDataPolicy: 'public chain state only; no keys, seeds, wallet credentials or Monero recovery data included',
  };
  if (opts.outFile) {
    fs.mkdirSync(path.dirname(opts.outFile), { recursive: true });
    fs.writeFileSync(opts.outFile, JSON.stringify(snapshot, null, 2) + '\n');
  }
  return snapshot;
}

export interface PreflightOptions {
  rpcUrl: string;
  programId: string;
  manifestFile?: string;
  execute?: boolean;
  spendingBudgetSol?: number;
}

export async function devnetPreflight(opts: PreflightOptions): Promise<Record<string, unknown>> {
  const snapshot = await devnetSnapshot({ rpcUrl: opts.rpcUrl, programId: opts.programId });
  const checks: Array<{ name: string; pass: boolean; detail: string }> = [];
  checks.push({ name: 'genesis hash is Solana devnet', pass: snapshot.genesisHash === DEVNET_GENESIS_HASH, detail: String(snapshot.genesisHash) });
  checks.push({ name: 'dedicated deployment manifest supplied', pass: !!opts.manifestFile && fs.existsSync(opts.manifestFile), detail: opts.manifestFile ?? 'missing --manifest' });
  checks.push({ name: 'explicit execution flag supplied', pass: opts.execute === true, detail: opts.execute ? 'true' : 'false; preflight remains read-only' });
  checks.push({ name: 'explicit spending budget supplied', pass: typeof opts.spendingBudgetSol === 'number' && opts.spendingBudgetSol > 0, detail: String(opts.spendingBudgetSol ?? 'missing') });
  checks.push({ name: 'core snapshot complete enough for planning', pass: snapshot.completeness !== 'INCOMPLETE', detail: String(snapshot.completeness) });
  // Compare deployed executable bytes against the repository artifact when
  // present. This detects source/deployment drift without trusting a program id.
  const localBinary = path.resolve(process.cwd(), '..', 'anchor-program', 'target', 'deploy', 'wrapsynth_vault_manager.so');
  if (fs.existsSync(localBinary)) {
    const localHash = crypto.createHash('sha256').update(fs.readFileSync(localBinary)).digest('hex');
    const remoteHash = String(((snapshot as any).programAccount?.programDataInfo?.executableSha256) ?? '');
    checks.push({ name: 'deployed program executable matches repository artifact', pass: remoteHash === localHash, detail: remoteHash ? `remote ${remoteHash} local ${localHash}` : 'remote executable hash unavailable' });
  } else {
    checks.push({ name: 'deployed program executable matches repository artifact', pass: false, detail: `local artifact missing at ${localBinary}` });
  }
  if (opts.manifestFile && fs.existsSync(opts.manifestFile)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(opts.manifestFile, 'utf8'));
      const ok = manifest.programId === opts.programId && manifest.operatorOwned === true && manifest.isolatedDeployment === true && Array.isArray(manifest.allowedVaults) && typeof manifest.maxSpendSol === 'number';
      checks.push({ name: 'manifest declares isolated operator-owned deployment, program id, allowed vaults and spend cap', pass: ok, detail: ok ? 'manifest structure accepted' : 'manifest missing required isolation fields' });
    } catch (e) {
      checks.push({ name: 'manifest declares isolated operator-owned deployment, program id, allowed vaults and spend cap', pass: false, detail: `manifest parse failed: ${(e as Error).message}` });
    }
  }
  const pass = checks.every(c => c.pass);
  return {
    type: 'wrapsynth-devnet-preflight',
    createdAt: new Date().toISOString(),
    pass,
    checks,
    snapshot,
    hardBoundaries: [
      'no mainnet execution mode exists',
      'no transaction is submitted without --execute, --manifest and --spending-budget-sol',
      'the adapter never uses production Monero wallets or real XMR',
      'the adapter never stops, restarts or reconfigures existing VPS services',
      'disruptive economic shocks belong in simulate/localnet mode, not shared devnet',
    ],
    statefulExecution: 'NOT IMPLEMENTED — operational drill runner intentionally refuses until an isolated operator-owned deployment manifest is supplied and drills are reviewed',
  };
}
