// Solana workspace — native in-app flow for non-EVM chains.
//
// Loaded by main.js instead of the EVM flows when the active chain has
// `evm: false` (currently Solana devnet). Mirrors the EVM app's 4-tab
// layout (Mint / Burn / Co-LP / Vaults) with Phantom + Anchor/web3.js
// underneath — same card, same wallet chrome, same stepper/pct-row CSS.
//
// The 1.9MB sdk.js bundle (web3.js + anchor + spl-token + shared client)
// is built by:  cd solana && npx esbuild frontend/mainapp-sdk.js \
//   --bundle --format=esm --inject:frontend/buffer-shim.js \
//   --outfile=../frontend/js/solana/sdk.js

import { getActiveChain, loadDeployment, MONERO_CONFIG } from '../config.js?v=3.98';
import {
    web3, splToken, BN,
    cfg, conn, program, attachWallet, walletTx, sendWalletTransaction, confirm, fetchRetry,
    vaultPda, pendingReturns, collateralAccounts, nextNonce, auctionPda, auctionBondEscrow, vaultCollateralAta,
    listVaults, pdas, accounts, secrets, secretRecovery, wsol,
    accruePoolLocal, sampleWindowTwap, minWindowPrice, deployedBackingTwap, kickBacking as sharedKickBacking,
    SECRET_REVEAL_SAFETY_MARGIN_SECONDS,
} from './sdk.js?v=22';
import { computeDepositAddress, computeBurnAddress, validateMintLpKeyBinding } from '../moneroCrypto.js?v=3.98';
import {
    initUI, showResumeBanner, hideResumeBanner,
    showMintComplete as showSharedMintComplete,
    showBurnComplete as showSharedBurnComplete,
    renderVaultPicker as renderSharedVaultPicker,
    makePieChart,
    setWithdrawReturnsVisible,
} from '../ui.js?v=3.98';
import {
    loadActiveSwaps, addOrUpdateActiveSwap, removeActiveSwap,
} from '../storage.js?v=3.98';
import {
    bytesToBase64, encryptSecretForStorage, normalizeTrackedSecretStorage, mountSecretStoreControls,
    getSecretStoreSnapshot, storedSecretUsesPassword,
} from '../secretStore.js?v=2';
import { combineSpendKeys, reverseHexBytes } from '../burnSweep.js?v=3.98';

const {
    PublicKey, SystemProgram, ComputeBudgetProgram, Transaction,
    LAMPORTS_PER_SOL,
} = web3;
const {
    TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync,
    createAssociatedTokenAccountInstruction, getAccount, unpackAccount,
} = splToken;

const $ = (id) => document.getElementById(id);
const CU = (u) => ComputeBudgetProgram.setComputeUnitLimit({ units: u });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const statusName = accounts.statusName;
const short = (a, n = 4) => a ? `${a.slice(0, n)}…${a.slice(-n)}` : '—';
const XMR_ICON = './monero-symbol-1280.png';
const WSXMR_ICON = './wrapsynth-symbol.png';
// Genesis hashes — used to detect Phantom/RPC sitting on the wrong cluster.
const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const CLUSTER_GENESIS = { devnet: DEVNET_GENESIS, 'mainnet-beta': MAINNET_GENESIS, mainnet: MAINNET_GENESIS };
const clusterName = () => cfg?.raw?.cluster || 'devnet';
const isMainnet = () => clusterName().startsWith('mainnet');
// Human cluster label for headers/badges/prompts.
const clusterLabel = () => isMainnet() ? 'mainnet-beta' : clusterName();
const collDecimals = () => cfg?.collateralDecimals ?? getActiveChain()?.collateral?.decimals ?? 9;
const collScale = () => 10 ** collDecimals();
const isWsolCollateral = () => wsol.isNativeWsol(cfg.collateralMint);
const fmtSol = (lamports) => (Number(lamports) / LAMPORTS_PER_SOL).toFixed(4);
const fmtWsxmr = (atomic) => (Number(atomic) / 1e8).toFixed(8);
const fmtColl = (raw) => (Number(raw) / collScale()).toFixed(Math.min(collDecimals(), 6)).replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1');
const fmtXmr = (atomic) => (Number(atomic) / 1e12).toFixed(8);
const collSymbol = () => getActiveChain()?.collateral?.symbol || (isWsolCollateral() ? 'SOL' : 'collateral');
const bytesHex = (arr) => Array.from(arr || [], (b) => b.toString(16).padStart(2, '0')).join('');
const isZero32 = (arr) => !arr || arr.length !== 32 || Array.from(arr).every((b) => b === 0);
const escapeHtml = (s) => String(s ?? '').replace(/[&<>'"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c]));


function trackedStateFromStorageData(data, secretHex) {
    const { pda, celebrated, createdAt, depositAddress, userPublicKeyHex, lpPublicSpendKeyHex, lpPublicViewKeyHex, sharedAddress, moneroTxHash, moneroTxHeight, restoreHeight, scanCursor, timeLockedPayment } = data;
    return {
        secret: secretHex ? { secret: Buffer.from(secretHex, 'hex') } : null,
        pda: new PublicKey(pda),
        celebrated: !!celebrated,
        createdAt,
        depositAddress,
        userPublicKeyHex,
        lpPublicSpendKeyHex,
        lpPublicViewKeyHex,
        sharedAddress,
        moneroTxHash,
        moneroTxHeight,
        restoreHeight,
        scanCursor,
        // Negative-security flag: once a time-locked payout has been observed it
        // must keep blocking manual confirmation even across browser restarts.
        timeLockedPayment: timeLockedPayment || null,
    };
}

async function readTrackedState(kind, idHex) {
    const raw = localStorage.getItem(`sol-${kind}-${idHex}`);
    if (!raw) return null;
    const data = JSON.parse(raw);
    // Restore metadata without decrypting. Password-protected secrets are
    // hydrated lazily by user/action-specific flows so opening the app never
    // produces a surprise password prompt.
    return trackedStateFromStorageData(data, null);
}

async function hydrateTrackedSecret(kind, idHex, st = null, { interactive = true } = {}) {
    const stateObj = kind === 'mint' ? mintState : burnState;
    st = st || stateObj[idHex];
    if (!st) throw new Error(`${kind} state not found in this browser`);
    const existing = burnSecretBytes(st);
    if (existing && existing.length === 32) return existing;
    const raw = localStorage.getItem(`sol-${kind}-${idHex}`);
    if (!raw) throw new Error(`missing ${kind} recovery secret in this browser`);
    const data = JSON.parse(raw);
    if (!interactive && storedSecretUsesPassword(data) && !getSecretStoreSnapshot().passwordUnlocked) {
        const err = new Error('password-protected recovery secret is locked');
        err.code = 'SECRET_STORE_PASSWORD_REQUIRED';
        throw err;
    }
    const secretHex = await normalizeTrackedSecretStorage(kind, idHex, data);
    st.secret = { secret: Buffer.from(secretHex, 'hex') };
    return st.secret.secret;
}

// ── Mint capacity (mirrors mint_flow.rs initiate_mint checks) ────────────────
// The mint's mutually-exclusive key bond is 110% of its par collateral. Other
// debt must remain covered after subtracting that bond from risk-adjusted
// backing; the physical bond itself must fit in idle collateral. Deployed co-LP
// collateral is valued from invariant shares at the weakest TWAP window (never
// live reserves), capped at deployed face and haircut to 70%, matching total_backing_with_market().
const toBig = (x) => BigInt(x?.toString?.() ?? x ?? 0);
const WSXMR_UNIT = 100_000_000n;
const DEBT_INDEX_PRECISION = 1_000_000_000_000_000_000n;
const DEPLOYED_COLP_HAIRCUT_BPS = 7_000n;
const BPS_DENOMINATOR = 10_000n;
const RATIO_PRECISION = 100n;
const ENDOGENOUS_MINT_RATIO = 150n;
const ENDOGENOUS_LIQUIDATION_RATIO = 120n;
const MIN_THRESHOLD_COLLATERAL = isWsolCollateral() ? 15_000_000_000n : 630_000_000n;
const MIN_POOL_SHARES = 1_000n;
const ORACLE_MIN_EXTERNAL_CREDIT_BPS = 500n;
const Q64 = 1n << 64n;
const U64_MAX = (1n << 64n) - 1n;
let globalDebtIndex = DEBT_INDEX_PRECISION;
let globalStateData = null;
let marketBackingState = null;
let marketPoolState = null;
let marketRiskState = null;

async function loadGlobalState() {
    const gs = await program.account.globalState.fetch(cfg.globalState).catch(() => null);
    globalStateData = gs;
    if (gs?.globalDebtIndex) globalDebtIndex = toBig(gs.globalDebtIndex);
    const pool = await program.account.marketPool.fetch(cfg.marketPool).catch(() => null);
    if (pool) {
        marketPoolState = pool;
        marketRiskState = endogenousRiskSnapshot(pool);
        const reserve = toBig(pool.collateralReserve);
        const unclaimed = toBig(pool.collateralFeesUnclaimed);
        marketBackingState = {
            principalReserve: reserve > unclaimed ? reserve - unclaimed : 0n,
            totalShares: toBig(pool.totalShares),
        };
        renderSolanaRiskStrip();
    }
}

// Frontend mirror of utils/market.rs. This is an estimate because the on-chain
// accrual uses the transaction clock, but it prevents the UI from advertising
// static-LP capacity when the stricter endogenous market oracle is active.
function spotPriceRaw(pool) {
    const wsx = toBig(pool.wsxmrReserve);
    if (!wsx) return 0n;
    return toBig(pool.collateralReserve) * WSXMR_UNIT / wsx;
}

// Delegates to the shared mirror of the fixed on-chain sampler (audit M2):
// buckets prorate by filled seconds, never nominal width.
function sampleRiskWindow(pool, windowSec, now) {
    const [price, liquidity] = sampleWindowTwap(pool, Number(windowSec), now);
    return { price, liquidity };
}

function endogenousRiskSnapshot(pool) {
    const now = Math.floor(Date.now() / 1000);
    // Shared emulation of accrue_market() at wall-clock now — including the
    // filled-seconds accounting the M2 sampler fix depends on.
    const riskPool = accruePoolLocal(pool, now);

    const windows = (pool.twapWindows || []).map((w) => Number(w?.toString?.() ?? w ?? 0));
    const samples = windows.map((w) => sampleRiskWindow(riskPool, w, riskPool.lastUpdate));
    const inactive = { active: false, mintThreshold: 0n, liquidationThreshold: 0n, harmonicLiquidity: 0n, prices: samples.map((x) => x.price) };
    if (!toBig(pool.oracleEnabled)) return inactive;
    if (samples.length < 3 || samples.some((x) => !x.price || !x.liquidity)) return inactive;
    let minLiquidity = samples[0].liquidity;
    for (const x of samples.slice(1)) if (x.liquidity < minLiquidity) minLiquidity = x.liquidity;
    const shares = toBig(pool.totalShares);
    if (shares < minLiquidity) minLiquidity = shares;
    if (minLiquidity < toBig(pool.minLiquidity) || minLiquidity < MIN_POOL_SHARES) return inactive;
    const requiredExternal = shares * ORACLE_MIN_EXTERNAL_CREDIT_BPS / BPS_DENOMINATOR;
    if (toBig(pool.externalColpCredit) < requiredExternal) return inactive;
    const prices = samples.map((x) => x.price);
    const maxPrice = prices.reduce((a, b) => a > b ? a : b, 0n);
    const minPrice = prices.reduce((a, b) => a < b ? a : b, prices[0]);
    const minDepth = toBig(pool.minDepthValue);
    if (minDepth > 0n) {
        const wsxValue = toBig(pool.wsxmrReserve) * minPrice / WSXMR_UNIT;
        const depth = toBig(pool.collateralReserve) + wsxValue;
        if (depth < minDepth) return inactive;
    }
    let mintThreshold = (maxPrice * ENDOGENOUS_MINT_RATIO + (RATIO_PRECISION - 1n)) / RATIO_PRECISION;
    if (mintThreshold < MIN_THRESHOLD_COLLATERAL) mintThreshold = MIN_THRESHOLD_COLLATERAL;
    let liquidationThreshold = minPrice * ENDOGENOUS_LIQUIDATION_RATIO / RATIO_PRECISION;
    if (!liquidationThreshold) liquidationThreshold = 1n;
    return { active: true, mintThreshold, liquidationThreshold, harmonicLiquidity: minLiquidity, prices };
}

function effectiveCoverageThreshold(v) {
    const declared = toBig(v.thresholdLamportsPerWsxmr);
    return marketRiskState?.active && marketRiskState.mintThreshold > declared
        ? marketRiskState.mintThreshold
        : declared;
}

function requiredCollateralLamports(wsxmrDebt, threshold) {
    return wsxmrDebt * threshold / WSXMR_UNIT;
}

function parLockLamports(wsxmrAtomic, threshold) {
    return (wsxmrAtomic * threshold * 110n) / WSXMR_UNIT / 100n;
}

function backingInfo(v) {
    const idle = toBig(v.collateralAmount) - toBig(v.lockedCollateral);
    const idleFree = idle > 0n ? idle : 0n;
    const deployed = toBig(v.deployedCollateral);
    // Mirror the on-chain H1 backing valuation exactly: the collateral leg is
    // reconstructed from invariant shares at the weakest fully-elapsed TWAP
    // window — never from live pool reserves — capped at face, 70% haircut, and
    // zero while any oracle window is unavailable.
    let deployedRisk = 0n;
    if (marketPoolState && toBig(v.coLpShares)) {
        const now = Math.floor(Date.now() / 1000);
        const accrued = accruePoolLocal(marketPoolState, now);
        deployedRisk = deployedBackingTwap(accrued, v, now);
    }
    // Kick/cure backing is deliberately different from mint capacity backing:
    // in-flight burn debt remains in liquidation obligations, so the exact
    // collateral reserve for those burns must be added back. Mint capacity still
    // uses `backing` below, which excludes every handshake lock conservatively.
    const burnLock0 = toBig(v.burnLockedCollateral);
    const locked = toBig(v.lockedCollateral);
    const burnLock = burnLock0 < locked ? burnLock0 : locked;
    // Kick/cure display must use the exact M1 static/oracle-dependent backing.
    // Mint-capacity backing above intentionally remains the program's separate
    // total_backing_with_market measure.
    const accruedForKick = marketPoolState
        ? accruePoolLocal(marketPoolState, Math.floor(Date.now() / 1000))
        : null;
    const exactKickBacking = accruedForKick
        ? sharedKickBacking(accruedForKick, v, Math.floor(Date.now() / 1000))
        : idleFree + burnLock;
    return {
        idleFree,
        deployed,
        deployedRisk,
        backing: idleFree + deployedRisk,
        nominalBacking: idleFree + deployed,
        burnLock,
        kickBacking: exactKickBacking,
        nominalKickBacking: idleFree + burnLock + deployed,
    };
}

function mintCapacity(v) {
    const backing = backingInfo(v);
    const actual = toBig(v.normalizedDebt) * globalDebtIndex / DEBT_INDEX_PRECISION;
    const base = actual + toBig(v.pendingDebt);
    const thr = effectiveCoverageThreshold(v);
    const cap = toBig(v.maxMintWsxmr); // 0 = uncapped
    const baseRequired = requiredCollateralLamports(base, thr);
    let lo = 0n, hi = cap > 0n ? cap : 10n ** 15n;
    while (lo < hi) {
        const mid = (lo + hi + 1n) / 2n;
        const bond = parLockLamports(mid, thr);
        // Debt caps bind in both oracle modes, including pending mints.
        let bootstrapOk = false;
        if (globalStateData && marketPoolState) {
            const globalCap = toBig(marketPoolState.bootstrapDebtCap);
            const vaultCap = toBig(marketPoolState.bootstrapVaultDebtCap);
            if (!globalCap || !vaultCap) bootstrapOk = false;
            else {
                const globalDebt = toBig(globalStateData?.globalTotalDebt);
                const pending = toBig(marketPoolState.pendingMintDebt);
                bootstrapOk = globalDebt + pending + mid <= globalCap && base + mid <= vaultCap;
            }
        }
        if (bootstrapOk && backing.idleFree >= bond && backing.backing >= baseRequired + bond) lo = mid; else hi = mid - 1n;
    }
    return { maxWsxmrAtomic: lo, backing, threshold: thr, baseDebt: base, baseRequired };
}

// XMR float → wsXMR atomic (xmr_amount / 1e4, same as the program).
const xmrToWsxmrAtomic = (xmrFloat) => BigInt(Math.round(xmrFloat * 1e12)) / 10_000n;

// ── State ───────────────────────────────────────────────────────────────────
let wallet = null;            // Phantom provider
// Wallet detection: prefer Phantom's namespaced provider, then any injected
// Solana wallet (Brave Wallet, Solflare, etc. can claim window.solana).
// A usable provider needs connect + signTransaction + a publicKey.
const getSolanaProvider = () => {
    const candidates = [window.phantom?.solana, window.solana];
    return candidates.find((p) =>
        p && typeof p.connect === 'function' && typeof p.signTransaction === 'function'
    ) || null;
};
const isPhantom = (p) => !!(p && (p.isPhantom || window.phantom?.solana === p));
let myVault = null;           // { pda, account } — currently selected vault
let selectedVaultStr = null;  // vault PDA string shared by all tabs
let manifestVaults = [];      // vault PDAs declared in deployment.solana.json
const mintState = {};         // idHex → { secret, pda, id, revealed?, req? }
const burnState = {};         // idHex → { secret, pda, id, confirmed? }
let burnInFlight = false;      // guard against double-click burn submission bursts
let xmrUsd = 0;
let solLamports = 0n, wsxmrAtomic = 0n; // cached for funding checklist

// ── Shared EVM UX infrastructure ────────────────────────────────────────────
// Solana keeps its chain-specific transaction/tracker logic here, but active
// operation persistence + the resume banner are the same storage/UI modules
// used by the EVM flows. Request ids are stored with a 0x prefix for consistency
// with EVM storage; Solana tracker keys remain the raw 64-char hex id.
let sharedUiReady = false;
const storageRequestId = (idHex) => idHex?.startsWith?.('0x') ? idHex : '0x' + idHex;
const trackerIdFromStorage = (requestId) => String(requestId || '').replace(/^0x/, '');

function ensureSharedUi() {
    if (sharedUiReady) return;
    initUI();
    sharedUiReady = true;
}

function secretPublicKeyHex(st) {
    try {
        if (st?.userPublicKeyHex) return st.userPublicKeyHex;
        if (st?.secret?.pubKey) return Buffer.from(st.secret.pubKey).toString('hex');
        const sec = burnSecretBytes(st);
        if (sec) return Buffer.from(secrets.computePublicKey(Buffer.from(sec))).toString('hex');
    } catch {}
    return '';
}

function solanaUxState(kind, status) {
    if (kind === 'mint') {
        return {
            pending: 'awaiting-lp-key',
            keyProvided: 'deposit',
            ready: 'lp-ready',
            secretRevealed: 'finalize',
            completed: 'completed',
            cancelled: 'cancelled',
            keyCancelled: 'recovery',
            expiredReady: 'recovery',
        }[status] || 'initiated';
    }
    return {
        requested: 'lp-propose',
        proposed: 'confirm-lock',
        committed: 'lp-finalize',
        completed: 'sweep-failed', // completed on-chain, XMR still claimed by keys
        cancelled: 'cancelled',
        slashed: 'cancelled',
    }[status] || 'evm-request';
}

function requestVaultBase58(req) {
    const pk = req?.lpVault || req?.vault;
    return pk?.toBase58?.() || myVault?.pda?.toBase58?.() || '';
}

// Hover risk disclosure. Mandatory user disclosure per the
// mainnet runbook: LP failure pays the collateral par floor, not XMR
// market value, and no pause/kill switch exists on any cluster.
function renderSolanaRiskBanner() {
    const title = $('risk-banner-title');
    const body = $('risk-banner-body');
    if (!title || !body) return;
    const sym = collSymbol();
    const floorRisk = `If an LP fails you are paid the vault's par floor (minimum 15 ${sym} per wsXMR) — <b>not XMR market value</b>; whenever XMR trades above that floor, an LP can profit by settling in ${sym} instead of delivering XMR.`;
    const noPause = `There is <b>no pause or kill switch</b>: no operator, admin, or multisig can freeze, halt, or reverse anything — in an incident your only protections are the supply caps, the liquidation auctions, and your own decision to exit.`;
    const close = `<b>Only deposit what you can afford to lose entirely.</b>`;
    if (isMainnet()) {
        title.textContent = `Solana mainnet — real ${sym} collateral and real XMR at stake`;
        body.innerHTML = `wsXMR is experimental, unaudited production software. Backing XMR is custodied by independent liquidity providers, not by the protocol. ${floorRisk} ${noPause} ${close}`;
    } else {
        title.textContent = `Solana ${clusterLabel()} — devnet collateral, but real mainnet XMR custody`;
        body.innerHTML = `wsXMR is experimental, unaudited software. Devnet ${sym} and wsXMR have no value, but the LP custody arrangement is the production rehearsal: backing XMR is real mainnet XMR custodied by the liquidity provider, not by the protocol. ${floorRisk} ${noPause} ${close}`;
    }
}

function renderSolanaResumeBanner() {
    if (!sharedUiReady) return;
    const swaps = loadActiveSwaps().filter((s) =>
        (s?.type === 'mint' || s?.type === 'burn') && s?.requestId
    );
    showResumeBanner(swaps, resumeSolanaSwap, resolveSolanaSwap);
}

function syncSolanaSwap(kind, idHex, st, extra = {}) {
    const req = st?.req;
    const status = statusName(req?.status);
    const state = extra.state || solanaUxState(kind, status);
    if (['completed', 'cancelled', 'expired'].includes(state)) return;
    const pub = secretPublicKeyHex(st);
    const depositAddress = extra.depositAddress || st?.depositAddress || undefined;
    if (depositAddress) st.depositAddress = depositAddress;
    const fingerprint = [state, status, depositAddress || '', st?.confirmed ? '1' : ''].join('|');
    if (st && st.uxFingerprint === fingerprint) return;
    if (st) st.uxFingerprint = fingerprint;

    const xmrAtomic = req?.xmrAmount != null ? Number(req.xmrAmount.toString()) : extra.xmrAtomic;
    const wsxmrAtomic = req?.wsxmrAmount != null ? Number(req.wsxmrAmount.toString()) : extra.wsxmrAtomic;
    const payload = {
        type: kind,
        requestId: storageRequestId(idHex),
        state,
        lpVault: requestVaultBase58(req),
        xmrAmount: xmrAtomic != null ? xmrAtomic / 1e12 : undefined,
        wsxmrAmount: wsxmrAtomic != null ? wsxmrAtomic / 1e8 : undefined,
        publicSpendKey: pub ? '0x' + pub : undefined,
        depositAddress,
        message: extra.message,
        dismissible: extra.dismissible,
        timestamp: st?.createdAt || Date.now(),
    };
    for (const k of Object.keys(payload)) if (payload[k] === undefined) delete payload[k];
    addOrUpdateActiveSwap(payload);
    renderSolanaResumeBanner();
}

function retireSolanaSwap(kind, idHex, st, { completed = false } = {}) {
    const terminalStatus = statusName(st?.req?.status);
    const mintRecoveryOutstanding = kind === 'mint'
        && ['keyCancelled', 'expiredReady'].includes(terminalStatus);
    if ((kind === 'burn' && completed) || mintRecoveryOutstanding) {
        // Unlike the collateral reward, the XMR itself is claimable only with
        // recovered/combined Monero keys. Keep the operation visible as a
        // resumable claim until the user explicitly dismisses it instead of
        // silently dropping recovery material.
        st.uxFingerprint = '';
        syncSolanaSwap(kind, idHex, st, {
            state: 'sweep-failed',
            dismissible: true,
            message: kind === 'burn'
                ? 'Burn complete — import the claim keys into a Monero wallet.'
                : 'Mint cancelled/expired — XMR recovery keys become available after the LP publishes its secret.',
        });
    } else {
        removeActiveSwap(storageRequestId(idHex));
    }
    renderSolanaResumeBanner();
}

function switchSolTab(tab) {
    document.querySelectorAll('#sol-tabs .tab').forEach((b) =>
        b.classList.toggle('active', b.dataset.solTab === tab));
    document.querySelectorAll('[data-sol-panel]').forEach((p) =>
        p.classList.toggle('hidden', p.dataset.solPanel !== tab));
    if (tab === 'lp') renderLpPanel(vaultsCache);
    if (tab === 'colp') refreshColpPositions();
}

async function ensureTrackedState(kind, idHex) {
    const stateObj = kind === 'mint' ? mintState : burnState;
    if (stateObj[idHex]) return stateObj[idHex];
    try {
        const restored = await readTrackedState(kind, idHex);
        if (!restored) return null;
        stateObj[idHex] = restored;
        if (kind === 'mint') trackMint(idHex); else trackBurn(idHex);
        return stateObj[idHex];
    } catch (e) {
        console.warn(`[solana] could not unlock stored ${kind} request:`, e);
        return null;
    }
}

async function resumeSolanaSwap(swap) {
    const idHex = trackerIdFromStorage(swap.requestId);
    const kind = swap.type;
    let st = kind === 'mint' ? mintState[idHex] : burnState[idHex];
    if (!st) st = await ensureTrackedState(kind, idHex);
    switchSolTab(kind === 'mint' ? 'mint' : 'burn');
    hideResumeBanner();
    if (!st) {
        log(`${kind} ${idHex.slice(0, 8)} has no local recovery secret in this browser`);
        return;
    }
    if (!st.req) {
        try {
            st.req = kind === 'mint'
                ? await program.account.mintRequest.fetch(st.pda)
                : await program.account.burnRequest.fetch(st.pda);
        } catch {}
    }
    if (kind === 'mint') {
        const status = statusName(st.req?.status);
        if (!wallet) {
            log(`mint ${idHex.slice(0, 8)} restored — connect Phantom, then claim/continue from the mint panel`);
        } else if ((status === 'ready' || status === 'secretRevealed') && $('sol-mint-claim')) {
            $('sol-mint-claim-row')?.classList.remove('hidden');
            $('sol-mint-claim').click();
        } else {
            log(`mint ${idHex.slice(0, 8)} restored — continue from the mint panel`);
        }
    } else {
        const status = statusName(st.req?.status);
        if (status === 'completed' || swap.state === 'sweep-failed') {
            showSolBurnCompletedUi(idHex, { interactive: true }).catch((e) => log('claim-keys unavailable: ' + e.message));
        } else {
            log(`burn ${idHex.slice(0, 8)} restored — continue from the burn panel`);
        }
    }
}

function resolveSolanaSwap(swap) {
    const idHex = trackerIdFromStorage(swap.requestId);
    const kind = swap.type;
    const key = `sol-${kind}-${idHex}`;
    const hasSecret = !!localStorage.getItem(key);
    const st = kind === 'mint' ? mintState[idHex] : burnState[idHex];
    const status = statusName(st?.req?.status);
    const chainTerminal = kind === 'mint'
        ? ['completed', 'cancelled'].includes(status)
        : status === 'completed'
            || (status === 'cancelled' && !st?.req?.abandoned)
            || (status === 'slashed' && burnAuctionClaimOf(st?.req) === 0n);
    const terminal = chainTerminal || ['completed', 'cancelled', 'expired'].includes(swap.state);
    if (swap.dismissible || terminal || !hasSecret) {
        removeActiveSwap(swap.requestId);
        renderSolanaResumeBanner();
        return;
    }
    switchSolTab(kind === 'mint' ? 'mint' : 'burn');
    hideResumeBanner();
    log(`${kind} ${idHex.slice(0, 8)} is still live on-chain — use the panel action (cancel/abort/claim) when available; export recovery data before hiding it`);
}

function renderSolanaRiskStrip() {
    const pool = marketPoolState;
    if (!pool) return;
    const scale = collScale();
    const sym = collSymbol();
    const coll = Number(toBig(pool.collateralReserve)) / scale;
    const wsx = Number(toBig(pool.wsxmrReserve)) / 1e8;
    const spot = wsx > 0 ? coll / wsx : 0;
    const set = (id, text) => { const el = $(id); if (el) el.textContent = text; };
    set('risk-mode', marketRiskState?.active ? 'Endogenous market active' : 'Endogenous market bootstrap');
    set('risk-mode-detail', `Solana backing is enforced by the vault collateral ledger and the protocol-owned wsXMR/${sym} market. Long-window oracle confidence is still bootstrapping on ${clusterLabel()}; use small amounts only.`);
    set('risk-liquidity', wsx > 0 ? `${wsx.toFixed(4)} wsXMR · ${coll.toFixed(4)} ${sym}` : 'bootstrapping');
    const oracleText = marketRiskState?.active
        ? `${(Number(marketRiskState.mintThreshold) / scale).toFixed(2)} ${sym}/wsXMR`
        : spot > 0 ? `spot ${spot.toFixed(2)} ${sym}/wsXMR + bootstrap` : 'unavailable';
    set('risk-mint-threshold', oracleText);
    set('risk-liquidation-threshold', 'auction');
}

// Solana analogue of fundingGuide.js — per-panel "are you funded?" checklist.
function renderSolFunding(mode) {
    const coll = myVault?.account;
    const griefSol = coll ? Number(toBig(coll.mintGriefingDeposit)) / 1e9 : null;
    const needSolMint = (griefSol ?? 0) + 0.01; // griefing deposit + gas buffer
    const rows = mode === 'mint' ? [
        [`SOL — gas + griefing deposit (~${griefSol != null ? griefSol.toFixed(4) : '…'} SOL)`,
            wallet ? Number(solLamports) / 1e9 >= needSolMint : null],
        ['XMR — in your Monero wallet; sent to the LP deposit address after initiating', null],
    ] : [
        ['wsXMR — the amount you want to burn (balance above)', wallet ? wsxmrAtomic > 0n : null],
        ['SOL — gas for the burn request', wallet ? solLamports > 2_000_000n : null],
    ];
    for (const el of document.querySelectorAll(`[data-sol-funding="${mode}"]`)) {
        el.innerHTML = `<div style="font-size:12.5px;color:var(--muted);line-height:1.7">
          <span style="font-weight:700;color:var(--text)">Funded for Solana ${clusterLabel()}?</span><br>
          ${rows.map(([t, ok]) => `<div>${ok == null ? '·' : ok ? '✓' : '✗'} ${t}</div>`).join('')}
        </div>`;
    }
}

// ── Workspace DOM ───────────────────────────────────────────────────────────
const VAULT_PICKER = (idp) => `
  <div class="vault-picker" id="${idp}-vault-picker">
    <div class="vp-selected" id="${idp}-vp-selected">
      <span class="vp-dot" style="background:var(--muted)"></span>
      <span class="vp-addr">Loading vaults…</span>
      <span class="vp-cr"></span>
      <span class="vp-chev"><svg viewBox="0 0 24 24"><path d="M7 10l5 5 5-5"/></svg></span>
    </div>
    <div class="vp-list" id="${idp}-vp-list"></div>
    <select id="${idp}-vault-select" style="display:none"></select>
  </div>`;

function buildWorkspace() {
    // Hide the EVM tabs + panels; the Solana workspace takes over the card.
    const existing = document.getElementById('solana-panel');
    if (existing) return existing;
    const card = document.querySelector('.card');
    if (!card) return null;
    card.querySelectorAll('.tabs, .body.panel').forEach((el) => el.classList.add('hidden'));

    const panel = document.createElement('div');
    panel.id = 'solana-panel';
    panel.className = 'body panel';
    panel.innerHTML = `
      <div class="label-row" style="margin-bottom:4px">
        <span>Solana ${clusterLabel()} · wsXMR backed by ${isMainnet() ? collSymbol() : 'devnet ' + collSymbol()} collateral</span>
        <span class="badge" style="font-size:11px;color:var(--warning,#f5a623)">${clusterLabel()}</span>
      </div>

      <div id="sol-connect-prompt" class="hidden" style="text-align:center;padding:26px 10px">
        <p style="color:var(--muted);margin-bottom:14px">Connect Phantom${isMainnet() ? '' : ` (set to <b>${clusterLabel()}</b>)`} to mint and burn wsXMR on Solana.</p>
        <button class="cta" id="sol-connect-phantom">Connect Phantom</button>
      </div>

      <div id="sol-workspace">
        <div class="label-row" style="margin-top:2px">
          <span class="bal" id="sol-status" style="font-size:11px"></span>
        </div>

        <div class="tabs" id="sol-tabs" style="margin-top:6px">
          <button class="tab active" data-sol-tab="mint">Mint</button>
          <button class="tab" data-sol-tab="burn">Burn</button>
          <button class="tab" data-sol-tab="colp">Co-LP</button>
          <button class="tab" data-sol-tab="lp">Vaults</button>
        </div>

        <div id="sol-recovery-security"></div>

        <!-- MINT PANEL -->
        <div class="body panel" id="sol-panel-mint" data-sol-panel="mint">
          <div class="label-row"><span>You send</span><span class="bal" id="sol-mint-xmr-bal">XMR balance: n/a</span></div>
          <div class="field">
            <input id="sol-mint-amount" inputmode="decimal" placeholder="0.0" />
            <span class="asset"><img src="${XMR_ICON}" alt="XMR" style="width:20px;height:20px;margin-right:6px">XMR</span>
          </div>
          <div class="usd-equiv" id="sol-mint-usd"></div>
          <div class="swap-mid"><div class="swap-ic">↓</div></div>
          <div class="label-row"><span>You receive</span><span id="sol-mint-rate">Select a vault</span></div>
          <div class="field">
            <input id="sol-mint-receive" placeholder="0.0" readonly />
            <span class="asset"><img src="${WSXMR_ICON}" alt="wsXMR" style="width:20px;height:20px;margin-right:6px">wsXMR</span>
          </div>

          <div class="meta" style="margin-top:14px">
            <div class="r"><span>LP Vault</span>${VAULT_PICKER('sol-mint')}</div>
            <div class="r"><span>Vault capacity</span><b id="sol-mint-capacity">—</b></div>
            <div class="r"><span id="sol-mint-fee-label">LP mint fee</span><b id="sol-mint-fee">—</b></div>
            <div class="r"><span>LP timeout window</span><b id="sol-mint-timeout">—</b></div>
            <div class="r"><span>Backing collateral</span><b id="sol-mint-backing">—</b></div>
          </div>

          <div id="sol-mint-lp-detail" class="lp-detail hidden">
            <div class="lp-detail-toggle" id="sol-mint-lp-detail-toggle">
              <span class="chev"><svg viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg></span>
              <span>LP Details</span>
            </div>
            <div class="lp-detail-body">
              <div class="lp-detail-top">
                <div class="lp-detail-stats" style="width:100%">
                  <div class="lp-stat-row"><span>Collateral</span><b id="sol-lp-collateral">—</b></div>
                  <div class="lp-stat-row"><span>Total debt</span><b id="sol-lp-debt">—</b></div>
                  <div class="lp-stat-row"><span>Pending debt</span><b id="sol-lp-pending">—</b></div>
                  <div class="lp-stat-row"><span>Mint capacity</span><b id="sol-lp-capacity">—</b></div>
                  <div class="lp-stat-row"><span>Griefing deposit</span><b id="sol-lp-griefing">—</b></div>
                  <div class="lp-stat-row"><span>Threshold</span><b id="sol-lp-threshold">—</b></div>
                  <div class="lp-stat-row"><span>LP address</span><a id="sol-lp-address-link" href="#" target="_blank" rel="noopener">Explorer ↗</a></div>
                </div>
              </div>
            </div>
          </div>

          <div id="sol-mint-funding" data-sol-funding="mint" style="margin:10px 0"></div>
          <button class="cta" id="sol-start-mint" disabled>Enter an amount</button>

          <div id="sol-mint-progress" class="stepper">
            <div class="steps">
              <div class="step" data-s="0"><div class="bar"></div><div class="t">Initiate<br>+ griefing deposit</div></div>
              <div class="step" data-s="1"><div class="bar"></div><div class="t">Send XMR<br>to deposit address</div></div>
              <div class="step" data-s="2"><div class="bar"></div><div class="t">LP confirms<br>receipt</div></div>
              <div class="step" data-s="3"><div class="bar"></div><div class="t">Finalize<br>reveal secret</div></div>
            </div>
            <div class="step-note" id="sol-mint-step-note"><span class="k" id="sol-mint-step-num">01</span><span id="sol-mint-step-text"></span></div>
            <div id="sol-mint-deadline" class="hidden" style="margin:12px 0;padding:12px;background:var(--warning-bg);border:1px solid var(--warning-border);border-radius:8px;font-size:13px">
              <div id="sol-mint-time-remaining"></div>
            </div>
            <div id="sol-mint-deposit" class="hidden" style="margin:12px 0">
              <canvas id="sol-mint-qr" style="display:none;margin:16px auto;width:200px;height:200px;background:#fff;border-radius:8px;padding:8px"></canvas>
              <div id="sol-deposit-addrbox" style="display:none;margin:12px 0;padding:12px;background:var(--input);border:1px solid var(--line);border-radius:8px"></div>
              <div id="sol-deposit-amount" style="display:none;margin:8px 0;text-align:center;font-size:14px;color:var(--teal);font-weight:600"></div>
              <button class="cta" id="sol-confirm-sent" style="width:100%;margin-top:12px;display:none">I've sent — track my transaction</button>
              <div id="sol-mint-tx-checker" class="hidden" style="margin-top:12px;padding:12px;background:var(--input);border:1px solid var(--line);border-radius:8px;text-align:left">
                <div style="font-size:12.5px;color:var(--text);margin-bottom:8px">
                  Waiting for LP verification — the LP scans automatically after ${MONERO_CONFIG.confirmations || 20} confirmations.
                </div>
                <div style="display:flex;gap:8px;align-items:center">
                  <input id="sol-mint-tx-input" type="text" placeholder="Paste your Monero txid to track confirmations" spellcheck="false" autocomplete="off"
                    style="flex:1;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:7px 10px;font-family:'JetBrains Mono',monospace;font-size:11px;color:var(--text)" />
                  <button class="mini" id="sol-mint-tx-check" style="white-space:nowrap;font-size:11px">Track</button>
                </div>
                <div id="sol-mint-tx-result" style="margin-top:8px;font-family:'JetBrains Mono',monospace;font-size:11px;line-height:1.6"></div>
              </div>
              <div style="margin-top:8px;text-align:center;font-size:11.5px;color:var(--faint)">Paste a txid for live status if you want — it is optional; the LP server scans this deposit address automatically.</div>
            </div>
            <div id="sol-mint-claim-row" class="hidden" style="margin-top:12px">
              <button class="claim-wsxmr-btn" id="sol-mint-claim" style="width:100%">
                <span class="claim-glow"></span>
                <span class="claim-content">
                  <span class="claim-icon"><svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg></span>
                  <span class="claim-text">Reveal secret &amp; claim wsXMR</span>
                </span>
              </button>
              <div class="usd-equiv" style="margin-top:8px">Two signatures — first reveal the secret, then finalize. If the second step fails, resume finalizes without revealing again.</div>
            </div>
            <div id="sol-mint-cancel-row" class="hidden" style="margin-top:10px;text-align:center">
              <button class="reset" id="sol-cancel-mint">↺ Cancel expired mint</button>
            </div>
            <div id="sol-mint-refund-row" class="hidden" style="margin-top:10px;padding:12px;border:1px solid var(--warning-border);border-radius:8px;background:var(--warning-bg);text-align:center">
              <div id="sol-mint-refund-note" style="font-size:12.5px;color:var(--muted);line-height:1.45;margin-bottom:10px"></div>
              <button class="cta ghost" id="sol-claim-mint-refund" style="width:100%">Claim LP failure refund</button>
            </div>
            <div id="sol-mint-claim-panel" class="hidden" style="margin-top:12px;padding:14px;border:1px solid var(--line-2);border-radius:10px;background:var(--input)"></div>
            <button class="reset" id="sol-reset-mint">↺ Hide local panel</button>
            <button class="reset" id="sol-export-mint" style="margin-left:8px">Export recovery data</button>
          </div>
        </div>

        <!-- BURN PANEL -->
        <div class="body panel hidden" id="sol-panel-burn" data-sol-panel="burn">
          <div class="label-row"><span>You burn</span><span class="bal" id="sol-burn-balance">Balance: -- wsXMR</span></div>
          <div class="field">
            <input id="sol-burn-amount" inputmode="decimal" placeholder="0.0" />
            <span class="asset"><img src="${WSXMR_ICON}" alt="wsXMR" style="width:20px;height:20px;margin-right:6px">wsXMR</span>
          </div>
          <div class="pct-row">
            <button class="percentage-btn" data-sol-pct="25">25%</button>
            <button class="percentage-btn" data-sol-pct="50">50%</button>
            <button class="percentage-btn" data-sol-pct="100">MAX</button>
            <span id="sol-burn-pct-feedback"></span>
            <span class="usd-equiv" id="sol-burn-usd"></span>
          </div>
          <div class="swap-mid"><div class="swap-ic">↓</div></div>
          <div class="label-row"><span>You receive</span><span id="sol-burn-rate">Select a vault</span></div>
          <div class="field">
            <input id="sol-burn-receive" placeholder="0.0" readonly />
            <span class="asset"><img src="${XMR_ICON}" alt="XMR" style="width:20px;height:20px;margin-right:6px">XMR</span>
          </div>

          <div class="meta" style="margin-top:14px">
            <div class="r"><span>LP Vault</span>${VAULT_PICKER('sol-burn')}</div>
            <div class="r"><span id="sol-burn-fee-label">Reward rate</span><b id="sol-burn-reward">—</b></div>
            <div class="r"><span>Min burn amount</span><b id="sol-burn-min">—</b></div>
            <div class="r"><span>LP timeout window</span><b id="sol-burn-timeout">—</b></div>
          </div>

          <div id="sol-burn-funding" data-sol-funding="burn" style="margin:10px 0"></div>
          <button class="cta" id="sol-start-burn" disabled>Enter an amount</button>

          <div id="sol-burn-progress" class="stepper">
            <div class="steps">
              <div class="step" data-s="0"><div class="bar"></div><div class="t">Request burn<br>lock wsXMR</div></div>
              <div class="step" data-s="1"><div class="bar"></div><div class="t">LP sends<br>XMR to you</div></div>
              <div class="step" data-s="2"><div class="bar"></div><div class="t">Confirm receipt<br>on-chain</div></div>
              <div class="step" data-s="3"><div class="bar"></div><div class="t">LP finalizes<br>reveal secret</div></div>
              <div class="step" data-s="4"><div class="bar"></div><div class="t">Claim XMR<br>with keys</div></div>
            </div>
            <div class="step-note" id="sol-burn-step-note"><span class="k" id="sol-burn-step-num">01</span><span id="sol-burn-step-text"></span></div>
            <div id="sol-burn-status-loading" class="burn-status-loading hidden"></div>
            <div id="sol-burn-deadline" class="hidden" style="margin:12px 0;padding:12px;background:var(--warning-bg);border:1px solid var(--warning-border);border-radius:8px;font-size:13px">
              <div id="sol-burn-time-remaining"></div>
            </div>
            <div id="sol-burn-verify" class="hidden" style="margin:12px 0;padding:12px;border:1px solid var(--line-2);border-radius:8px;font-size:13px">
              <div class="label-row"><span>Verify LP XMR payment</span></div>
              <div style="color:var(--muted);margin-top:6px">The LP pays the shared Monero address below. The app can scan Monero with your view key using remote-node assistance, but remote nodes are not consensus proof and this app never confirms receipt automatically. Verify the payment in your own Monero wallet/node before manually confirming.</div>
              <div style="margin-top:10px;font-size:12px;color:var(--muted)">Shared XMR address</div>
              <div id="sol-burn-shared-address" style="word-break:break-all;font-size:12px;line-height:1.55;margin-top:3px;color:var(--fg)">—</div>
              <div id="sol-burn-scan-status" style="margin-top:10px;color:var(--muted);font-size:12.5px">Waiting for LP proposal…</div>
              <button class="cta ghost" id="sol-burn-confirm-manual" style="width:100%;margin-top:12px">I verified the XMR independently — confirm receipt</button>
              <div id="sol-burn-manual-note" style="margin-top:7px;font-size:11.5px;color:var(--warning,#f5a623);line-height:1.45">Manual confirmation is final. Confirm only after independently checking the exact payment in your own Monero wallet/node.</div>
            </div>
            <div id="sol-burn-claim-panel" class="burn-keys-fallback hidden"></div>
            <div id="sol-burn-abort-row" class="hidden" style="margin-top:10px;text-align:center">
              <button class="reset" id="sol-abort-burn">↺ Abort burn request</button>
            </div>
            <div id="sol-burn-recovery-row" class="hidden" style="margin-top:10px;padding:12px;border:1px solid var(--warning-border);border-radius:8px;background:var(--warning-bg)">
              <div id="sol-burn-recovery-note" style="font-size:12.5px;color:var(--muted);line-height:1.45;margin-bottom:10px"></div>
              <div style="display:flex;flex-direction:column;gap:8px">
                <button class="cta ghost hidden" id="sol-force-settle-burn" style="width:100%">Force-settle for collateral</button>
                <button class="cta ghost hidden" id="sol-market-settle-burn" style="width:100%">Take SOL at the pool price</button>
                <button class="cta ghost hidden" id="sol-claim-slashed-burn" style="width:100%">Claim slashed collateral</button>
                <button class="cta ghost hidden" id="sol-reclaim-abandoned-burn" style="width:100%">Reclaim wsXMR from abandoned burn</button>
              </div>
            </div>
            <button class="reset" id="sol-reset-burn">↺ Hide local panel</button>
            <button class="reset" id="sol-export-burn" style="margin-left:8px">Export recovery data</button>
          </div>
        </div>

        <!-- CO-LP PANEL -->
        <div class="body panel hidden" id="sol-panel-colp" data-sol-panel="colp">
          <div style="padding:0 4px">
            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px">
              <h3 style="font-family:'Plus Jakarta Sans';font-size:15px;font-weight:600">Your Co-LP Requests & Positions</h3>
              <button class="cta ghost" id="sol-colp-refresh" style="padding:6px 10px;font-size:13px">↻ Refresh</button>
            </div>
            <div id="sol-colp-pending" class="hidden">
              <span>Pending returns: <b id="sol-colp-pending-amt"></b></span>
              <button class="cta ghost" id="sol-colp-withdraw">Withdraw</button>
            </div>
            <div id="sol-colp-positions" style="margin-bottom:20px">
              <div style="text-align:center;padding:20px;color:var(--muted);font-size:13px">Connect wallet to see positions</div>
            </div>

            <h3 style="font-family:'Plus Jakarta Sans';font-size:15px;font-weight:600;margin:20px 0 12px">Open New Position</h3>
            <div class="label-row"><span>Your wsXMR Balance</span><span id="sol-colp-balance">--</span></div>
            <div class="label-row"><span>Your Collateral Balance</span><span id="sol-colp-collateral-balance">--</span></div>
            <div class="label-row"><span>Pool Quote</span><span id="sol-colp-quote">--</span></div>
            <div class="label-row"><span>Oracle Guard</span><span id="sol-colp-oracle">--</span></div>
            <div class="addr-field" style="margin-top:10px">
              <input id="sol-colp-amount" type="number" step="0.0001" placeholder="wsXMR amount to provide" />
            </div>
            <div class="addr-field" style="margin-top:8px">
              <input id="sol-colp-min-collateral" type="number" step="0.000001" placeholder="minimum collateral floor (optional)" />
            </div>
            <div class="pct-row">
              <button class="colp-percentage-btn" data-sol-colp-pct="25">25%</button>
              <button class="colp-percentage-btn" data-sol-colp-pct="50">50%</button>
              <button class="colp-percentage-btn" data-sol-colp-pct="100">MAX</button>
            </div>
            <button class="cta" id="sol-colp-open" disabled>Request Co-LP Position</button>
            <div id="sol-colp-status" style="display:none;margin-top:10px;padding:10px 12px;border:1px solid var(--line-2);border-radius:8px;font-size:13px;color:var(--muted);line-height:1.5"></div>
            <p style="margin-top:14px;font-size:12px;color:var(--muted)">
              Co-LP uses the protocol-owned wsXMR/collateral market on Solana. Your wsXMR is
              escrowed on-chain when you request a position; the vault LP fulfills it by supplying
              the pool-proportional collateral leg. Either party can cancel an unfulfilled request,
              and either party can unwind an active position.
            </p>
          </div>
        </div>

        <!-- VAULTS (LP) PANEL -->
        <div class="body panel hidden" id="sol-panel-lp" data-sol-panel="lp">
          <div class="vault-head">
            <h3>LP Vaults</h3>
            <button class="mini" id="sol-new-vault">+ Create Vault</button>
          </div>
          <div id="sol-lp-vaults" class="vault-grid">
            <div style="text-align:center;padding:20px;color:var(--muted);font-size:13px">Loading…</div>
          </div>
          <div id="sol-lp-manage" class="hidden" style="margin-top:20px;padding-top:16px;border-top:1px solid var(--line-2)">
            <h3 style="font-family:'Plus Jakarta Sans';font-size:14px;font-weight:600;margin-bottom:12px">Manage your vault</h3>
            <div class="meta" id="sol-lp-own-stats" style="margin-bottom:12px"></div>
            <div class="label-row"><span>Deposit collateral</span></div>
            <div class="addr-field" style="display:flex;gap:8px">
              <input id="sol-lp-deposit-amt" inputmode="decimal" placeholder="0.0" />
              <button class="mini" id="sol-lp-deposit-max" type="button">MAX free</button>
            </div>
            <button class="cta ghost" id="sol-lp-deposit-btn" style="margin-top:8px">Deposit</button>
            <div class="label-row" style="margin-top:14px"><span>Withdraw collateral</span></div>
            <div class="addr-field" style="display:flex;gap:8px">
              <input id="sol-lp-withdraw-amt" inputmode="decimal" placeholder="0.0" />
              <button class="mini" id="sol-lp-withdraw-max" type="button">MAX free</button>
            </div>
            <button class="cta ghost" id="sol-lp-withdraw-btn" style="margin-top:8px">Withdraw</button>
            <h3 style="font-family:'Plus Jakarta Sans';font-size:14px;font-weight:600;margin:20px 0 10px">Vault config</h3>
            <div class="meta">
              <div class="r"><span>Threshold (collateral base units / 1e8 wsXMR)</span><input id="sol-cfg-threshold" style="width:130px;background:var(--bg2,#1a1f2a);border:1px solid var(--line-2);border-radius:6px;color:inherit;padding:4px 8px;font-size:12px" /></div>
              <div class="r"><span>Max mint (wsXMR)</span><input id="sol-cfg-maxmint" style="width:130px;background:var(--bg2,#1a1f2a);border:1px solid var(--line-2);border-radius:6px;color:inherit;padding:4px 8px;font-size:12px" /></div>
              <div class="r"><span>Min burn (wsXMR)</span><input id="sol-cfg-minburn" style="width:130px;background:var(--bg2,#1a1f2a);border:1px solid var(--line-2);border-radius:6px;color:inherit;padding:4px 8px;font-size:12px" /></div>
              <div class="r"><span>Mint timeout (s)</span><input id="sol-cfg-minttimeout" style="width:130px;background:var(--bg2,#1a1f2a);border:1px solid var(--line-2);border-radius:6px;color:inherit;padding:4px 8px;font-size:12px" /></div>
              <div class="r"><span>Burn timeout (s)</span><input id="sol-cfg-burntimeout" style="width:130px;background:var(--bg2,#1a1f2a);border:1px solid var(--line-2);border-radius:6px;color:inherit;padding:4px 8px;font-size:12px" /></div>
              <div class="r"><span>Griefing deposit (lamports)</span><input id="sol-cfg-griefing" style="width:130px;background:var(--bg2,#1a1f2a);border:1px solid var(--line-2);border-radius:6px;color:inherit;padding:4px 8px;font-size:12px" /></div>
            </div>
            <button class="cta ghost" id="sol-cfg-save" style="margin-top:10px">Save config</button>
          </div>
        </div>

      </div>
    `;
    const panels = card.querySelectorAll('.body.panel:not(#solana-panel)');
    card.insertBefore(panel, panels[panels.length - 1]?.nextSibling || null);
    return panel;
}

// ── Helpers ─────────────────────────────────────────────────────────────────
const log = (msg) => {
    console.log('[solana]', msg);
};
const setStatus = (t) => { const el = $('sol-status'); if (el) el.textContent = t; };
// Solscan mainnet is the bare URL — only non-mainnet clusters need ?cluster=.
const explorerUrl = (kind, addr) =>
    `${getActiveChain()?.explorer}/${kind}/${addr}${isMainnet() ? '' : `?cluster=${clusterName()}`}`;

const ataOf = (mint, owner) =>
    getAssociatedTokenAddressSync(mint, owner, true, TOKEN_2022_PROGRAM_ID);
const tokenBal = async (ata, tokenProgram = TOKEN_2022_PROGRAM_ID) =>
    getAccount(conn, ata, undefined, tokenProgram)
        .then((a) => BigInt(a.amount.toString())).catch(() => 0n);
const tokenBalStrict = async (ata, tokenProgram = TOKEN_2022_PROGRAM_ID) => {
    try {
        const a = await getAccount(conn, ata, undefined, tokenProgram);
        return BigInt(a.amount.toString());
    } catch (e) {
        const errText = `${e.constructor?.name || ''} ${e.message || ''}`;
        if (/TokenAccountNotFound|could not find account|account does not exist/i.test(errText)) return 0n;
        throw e;
    }
};

function tokenAmountFromInfo(ata, info, tokenProgram = TOKEN_2022_PROGRAM_ID) {
    if (!info) return 0n;
    try { return BigInt(unpackAccount(ata, info, tokenProgram).amount.toString()); }
    catch { return 0n; }
}

async function ensureAta(mint, owner, tokenProgram = TOKEN_2022_PROGRAM_ID) {
    const ata = getAssociatedTokenAddressSync(mint, owner, true, tokenProgram);
    if (!(await conn.getAccountInfo(ata))) {
        const tx = new Transaction().add(createAssociatedTokenAccountInstruction(
            wallet.publicKey, ata, owner, mint, tokenProgram));
        const sig = await sendWalletTransaction(tx, wallet);
        await confirm(sig);
    }
    return ata;
}

// Stepper — same .cur/.done classes the EVM flow uses.
function setStep(prefix, idx, note) {
    const wrap = $(prefix + '-progress');
    if (!wrap) return;
    wrap.classList.add('show');
    wrap.querySelectorAll('.step').forEach((el, i) => {
        el.classList.toggle('cur', i === idx);
        el.classList.toggle('done', i < idx);
    });
    const num = $(prefix + '-step-num');
    const txt = $(prefix + '-step-text');
    if (num) num.textContent = String(idx + 1).padStart(2, '0');
    if (txt) txt.textContent = note || '';
}
function hideStep(prefix) {
    const wrap = $(prefix + '-progress');
    if (wrap) wrap.classList.remove('show');
    if (prefix === 'sol-burn') setSolBurnLoading(null);
}

function setSolBurnLoading(status, detail = '') {
    const el = $('sol-burn-status-loading');
    if (!el) return;
    if (!status) {
        el.classList.add('hidden');
        el.innerHTML = '';
        return;
    }
    const waiting = /waiting|scanning|submitting|verifying|checking|confirming|sending/i.test(status);
    const spinner = '<svg class="spin" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>';
    el.innerHTML = `${waiting ? spinner : '<span style="font-size:16px;line-height:1">✓</span>'}<span>${escapeHtml(status)}${detail ? `<span class="burn-status-detail">${escapeHtml(detail)}</span>` : ''}</span>`;
    el.classList.remove('hidden');
}

async function generateQr(canvas, data) {
    try {
        const QRCode = await import('../vendor/qrcode.js');
        await QRCode.toCanvas(canvas, data, { width: 180, margin: 1, color: { dark: '#000', light: '#fff' } });
    } catch (e) { log('qr generation failed: ' + e.message); }
}

async function loadManifestVaults() {
    // Vault discovery without getProgramAccounts or any LP HTTP service:
    // deployment manifests declare the initial vault PDAs explicitly.
    try {
        const d = await loadDeployment('solana');
        manifestVaults = (d?.vaults || []).filter(Boolean);
    } catch {}
    return manifestVaults;
}

// Warn when the connected cluster isn't the one this deployment targets —
// the #1 cause of "connected but nothing loads" (Phantom defaults to mainnet).
async function checkCluster() {
    try {
        const gh = await conn.getGenesisHash();
        const want = CLUSTER_GENESIS[clusterName()] || null;
        if (want && gh !== want) {
            log(`WARNING: RPC cluster is not ${clusterLabel()} — switch Phantom to ${clusterLabel()}`);
            setStatus(`wrong cluster — set Phantom to ${clusterLabel()}`);
        } else {
            log(`cluster ok (${cfg.raw.cluster})`);
        }
    } catch (e) { log('cluster check failed: ' + e.message); }
}

// ── Vault + balances ────────────────────────────────────────────────────────
// getProgramAccounts (listVaults) is heavily rate-limited on the public
// devnet RPC — prefer single-account fetches of known vault PDAs and only
// scan when the on-chain count shows additional vaults beyond the manifest.
async function fetchVaultByPda(pdaStr) {
    try {
        const pda = new PublicKey(pdaStr);
        // Existence pre-check: a missing vault PDA must NOT go through
        // fetchRetry — Anchor throws immediately and 8×3s retries made vault
        // loading take ~20s for wallets with no vault of their own.
        if (!(await conn.getAccountInfo(pda))) return null;
        const account = await fetchRetry(() => program.account.vault.fetch(pda), 3, 1200);
        return { publicKey: pda, account };
    } catch { return null; }
}

async function discoverVaults() {
    const known = [...new Set(manifestVaults)];
    if (!known.length) await loadManifestVaults();
    known.push(...manifestVaults);
    if (wallet) {
        const own = vaultPda(wallet.publicKey).toBase58();
        if (!known.includes(own)) known.push(own);
    }
    const uniq = [...new Set(known)];
    // One batched getMultipleAccountsInfo for every known vault PDA instead
    // of 2 parallel calls per vault — the public devnet RPC per-method rate
    // limit (40/10s) was tripped by the burst and 429'd the whole app.
    // fetchMultiple returns null for accounts that don't exist, so no
    // per-account existence pre-check is needed either.
    let out = [];
    try {
        const pubkeys = uniq.map((p) => new PublicKey(p));
        const fetched = await fetchRetry(() => program.account.vault.fetchMultiple(pubkeys), 3, 1200);
        out = fetched.map((account, i) => account ? { publicKey: pubkeys[i], account } : null).filter(Boolean);
    } catch {
        // Batch decode failure — fall back to individual fetches.
        out = (await Promise.all(uniq.map(fetchVaultByPda))).filter(Boolean);
    }
    if (!out.length || !globalStateData || out.length < Number(globalStateData.vaultCount)) {
        try {
            const found = new Map(out.map(row => [row.publicKey.toBase58(), row]));
            for (const row of await listVaults()) found.set(row.publicKey.toBase58(), row);
            return [...found.values()];
        } catch (e) {
            log('vault discovery failed (RPC rate limit?): ' + e.message);
        }
    }
    return out;
}

function vaultLabel({ publicKey: pda, account: v }) {
    const own = wallet && v.lpAddress?.equals?.(wallet.publicKey);
    return `${short(pda.toBase58(), 6)} · ${fmtColl(backingInfo(v).backing)} risk backing · debt ${fmtWsxmr(v.normalizedDebt)}` +
        (own ? '  [yours]' : '');
}

async function refreshVaults() {
    setStatus('loading vaults…');
    await loadGlobalState();
    const vaults = await discoverVaults();
    vaultsCache = vaults;
    if (!vaults.length) {
        for (const p of PICKER_PREFIXES) {
            const vp = $(`${p}-vp-selected .vp-addr`);
            if (vp) vp.textContent = 'No vaults found — retry?';
        }
        setStatus('no vaults');
        renderLpPanel([]);
        return;
    }
    setStatus('—');
    // Persist selection; default to the first manifest/LP vault.
    const pdaStrs = vaults.map((v) => v.publicKey.toBase58());
    if (!selectedVaultStr || !pdaStrs.includes(selectedVaultStr)) {
        selectedVaultStr = pdaStrs[0];
    }
    // Per-panel pickers (mint + burn) all mirror the shared selection. The
    // renderer itself is the same vault-picker component used by the EVM app;
    // Solana vault accounts are normalized into its display shape below.
    await refreshVault();
    renderVaultPicker();
    renderLpPanel(vaults);
}

const PICKER_PREFIXES = ['sol-mint', 'sol-burn'];

function sharedVaultDisplayShape(entry) {
    const v = entry.account;
    const cap = mintCapacity(v);
    const totalDebt = toBig(v.normalizedDebt) + toBig(v.pendingDebt);
    return {
        address: entry.publicKey.toBase58(),
        name: entry.publicKey.toBase58(),
        collateralAmount: Number(toBig(v.collateralAmount)) / collScale(),
        actualDebt: Number(totalDebt),
        thresholdSharesPerWsxmr: Number(effectiveCoverageThreshold(v)) * (10 ** (18 - collDecimals())),
        maxMintCapacityXmr: Number(cap.maxWsxmrAtomic) / 1e8,
        mintFeeBps: Number(v.mintFeeBps),
        lockedCollateral: toBig(v.lockedCollateral),
        capacityAvailable: true,
        capacityEstimated: true,
        marketCR: null,
    };
}

function renderVaultPicker() {
    if (!vaultsCache.length) return;
    const ordered = [...vaultsCache].sort((a, b) =>
        (a.publicKey.toBase58() === selectedVaultStr ? -1 : 0) -
        (b.publicKey.toBase58() === selectedVaultStr ? -1 : 0));
    const shaped = ordered.map(sharedVaultDisplayShape);
    for (const p of PICKER_PREFIXES) renderSharedVaultPicker(p, shaped);
}
let vaultsCache = [];

async function refreshVault() {
    if (!selectedVaultStr) return;
    const pda = new PublicKey(selectedVaultStr);
    const v = await program.account.vault.fetch(pda).catch(() => null);
    if (!v) return;
    myVault = { pda, account: v };
    const coll = fmtColl(v.collateralAmount);
    const debt = fmtWsxmr(v.normalizedDebt);
    const pend = fmtWsxmr(v.pendingDebt);
    const fee = Number(v.mintFeeBps) / 100;
    const rwd = Number(v.burnRewardBps) / 100;
    const timeout = Number(v.mintTimeoutSeconds?.toString?.() ?? v.mintTimeoutSeconds);
    const cap = mintCapacity(v);
    // EVM parity: timeout shows as hours + "slash protected"; backing shows
    // collateral symbol + coverage % (free collateral vs debt at threshold).
    const fmtTimeout = (sec) => {
        const s = Number(sec?.toString?.() ?? sec ?? 0);
        return s >= 3600 ? `${(s / 3600).toFixed(1)}h · slash protected` : `${Math.round(s / 60)}m · slash protected`;
    };
    const declaredRequired = requiredCollateralLamports(cap.baseDebt, toBig(v.thresholdLamportsPerWsxmr));
    const coverage = declaredRequired > 0n ? Number(cap.backing.backing) / Number(declaredRequired) * 100 : null;
    // Per-tab meta rows
    const set = (id, t) => { const el = $(id); if (el) el.textContent = t; };
    set('sol-mint-fee', `${fee}%`);
    set('sol-mint-timeout', fmtTimeout(v.mintTimeoutSeconds));
    const riskBacking = fmtColl(cap.backing.backing);
    set('sol-mint-backing', coverage != null ? `${riskBacking} risk-adj collateral · ${coverage.toFixed(0)}% debt coverage` : `${riskBacking} risk-adj collateral`);
    set('sol-burn-reward', `${rwd}%`);
    set('sol-burn-min', `${fmtWsxmr(minimumBurnAtomic(v))} wsXMR`);
    set('sol-burn-timeout', fmtTimeout(v.burnTimeoutSeconds));
    // LP detail block
    const lpColl = $('sol-lp-collateral'); if (lpColl) lpColl.textContent = `${coll} collateral`;
    const lpDebt = $('sol-lp-debt'); if (lpDebt) lpDebt.textContent = `${debt} wsXMR`;
    const lpPend = $('sol-lp-pending'); if (lpPend) lpPend.textContent = `${pend} wsXMR`;
    const oracleAdjusted = effectiveCoverageThreshold(v) > toBig(v.thresholdLamportsPerWsxmr);
    const capStr = `${(Number(cap.maxWsxmrAtomic) / 1e8).toFixed(4)} XMR${oracleAdjusted ? ' · oracle-adjusted' : ''}`;
    const lpCap = $('sol-lp-capacity');
    if (lpCap) lpCap.textContent = capStr;
    const mCap = $('sol-mint-capacity');
    if (mCap) mCap.textContent = capStr;
    const lpGrief = $('sol-lp-griefing'); if (lpGrief) lpGrief.textContent = `${fmtSol(v.mintGriefingDeposit)} SOL`;
    const effThr = effectiveCoverageThreshold(v);
    const lpThr = $('sol-lp-threshold');
    if (lpThr) lpThr.textContent = effThr !== toBig(v.thresholdLamportsPerWsxmr)
        ? `${fmtColl(effThr)} collateral/wsXMR (market; LP floor ${fmtColl(v.thresholdLamportsPerWsxmr)})`
        : `${fmtColl(effThr)} collateral/wsXMR`;
    const lpLink = $('sol-lp-address-link');
    if (lpLink && v.lpAddress) { lpLink.textContent = short(v.lpAddress.toBase58(), 8); lpLink.href = explorerUrl('address', v.lpAddress.toBase58()); }
    renderVaultPicker();
    updateMintEstimate();
    updateBurnEstimate();
    updateActionButtons();
    renderLpPanel(vaultsCache);
}

async function refreshAll() {
    if (!wallet) return;
    await loadGlobalState().catch(() => {});
    await refreshVaults().catch((e) => log('vault refresh failed: ' + e.message));
    const collateralAta = getAssociatedTokenAddressSync(cfg.collateralMint, wallet.publicKey, true, TOKEN_PROGRAM_ID);
    const wsxmrAta = ataOf(cfg.wsxmrMint, wallet.publicKey);
    const pr = pendingReturns(wallet.publicKey);
    // Batch the three account reads into one RPC call. On public devnet every
    // request counts against a small per-IP budget, and this refresh runs on
    // connect plus after every action.
    const [sol, accountInfos] = await Promise.all([
        conn.getBalance(wallet.publicKey),
        conn.getMultipleAccountsInfo([wsxmrAta, collateralAta, pr]),
    ]);
    const [wsxmrInfo, collInfo, prInfo] = accountInfos || [];
    const wsxmr = tokenAmountFromInfo(wsxmrAta, wsxmrInfo, TOKEN_2022_PROGRAM_ID);
    const coll = tokenAmountFromInfo(collateralAta, collInfo, TOKEN_PROGRAM_ID);
    solLamports = BigInt(sol); wsxmrAtomic = wsxmr;
    const totalColl = isWsolCollateral() ? solLamports + coll : coll;
    const ccb = $('sol-colp-collateral-balance');
    if (ccb) ccb.textContent = `${fmtColl(totalColl)} ${collSymbol()}`;
    renderSolFunding('mint');
    renderSolFunding('burn');
    const hdrBal = $('user-balance');
    if (hdrBal) hdrBal.textContent = `${fmtWsxmr(wsxmr)} wsXMR`;
    const bb = $('sol-burn-balance');
    if (bb) bb.textContent = `Balance: ${fmtWsxmr(wsxmr)} wsXMR`;
    const cb = $('sol-colp-balance');
    if (cb) cb.textContent = fmtWsxmr(wsxmr) + ' wsXMR';
    const prAcc = prInfo ? program.coder.accounts.decode('pendingReturns', prInfo.data) : null;
    const solPending = prAcc ? BigInt(prAcc.solAmount.toString()) : 0n;
    const collPending = prAcc ? BigInt(prAcc.collateralAmount.toString()) : 0n;
    const hasCol = collPending > 0n;
    const hasSol = solPending > 0n;
    const returnParts = [];
    if (hasSol) returnParts.push(`${fmtSol(solPending)} SOL`);
    if (hasCol) returnParts.push(`${fmtColl(collPending)} ${collSymbol()}`);
    const amt = returnParts.length ? returnParts.join(' + ') : 'none';
    const withdrawLabel = returnParts.length ? `Withdraw ${returnParts.join(' + ')}` : 'Withdraw returns';
    const pel = $('sol-pending'); if (pel) pel.textContent = amt;
    const cpa = $('sol-colp-pending-amt'); if (cpa) cpa.textContent = amt;
    const solWithdraw = $('sol-withdraw');
    if (solWithdraw) solWithdraw.textContent = withdrawLabel;
    const colpWithdraw = $('sol-colp-withdraw');
    if (colpWithdraw) colpWithdraw.textContent = withdrawLabel;
    $('sol-colp-pending')?.classList.toggle('hidden', !(hasCol || hasSol));
    $('sol-withdraw')?.classList.toggle('hidden', !(hasCol || hasSol));
    setWithdrawReturnsVisible(hasCol || hasSol, withdrawLabel);
}

// ── Wallet chrome ───────────────────────────────────────────────────────────
function setWalletChrome() {
    const connected = !!wallet;
    // Workspace stays visible pre-connect (vault reads are permissionless);
    // action buttons stay disabled until a wallet is attached.
    $('sol-connect-prompt')?.classList.toggle('hidden', connected);
    const cw = $('connect-wallet');
    const ci = $('connected-info');
    const dw = $('disconnect-wallet');
    const addr = wallet ? wallet.publicKey.toBase58() : '';
    if (cw) { cw.classList.toggle('hidden', connected); cw.textContent = 'Connect wallet'; }
    if (ci) {
        ci.classList.toggle('hidden', !connected);
        const ua = $('user-address'); if (ua) ua.textContent = short(addr, 6);
        const ub = $('user-balance'); if (ub) ub.textContent = '…';
    }
    if (dw) dw.classList.toggle('hidden', !connected);
}

async function connectPhantom() {
    const prov = getSolanaProvider();
    const provName = prov ? (isPhantom(prov) ? 'Phantom' : (prov.isPhantom ? 'phantom?' : (prov.constructor?.name || 'solana wallet'))) : 'NONE';
    log(`connect clicked — provider: ${provName}`);
    setStatus('connecting…');
    if (!prov) {
        log(`No Solana wallet detected — install Phantom${isMainnet() ? '' : ` and set the network to ${clusterLabel()}`}`);
        const prompt = $('sol-connect-prompt');
        if (prompt) {
            prompt.innerHTML = `
              <p style="color:var(--warning,#f5a623);margin-bottom:10px">
                No Solana wallet detected in this browser.
              </p>
              <p style="color:var(--muted);font-size:13px;margin-bottom:14px">
                Install <a href="https://phantom.com" target="_blank" rel="noopener" style="color:var(--teal)">Phantom</a>,
                set its network to <b>Devnet</b>, then reload this page.
                (Brave: check brave://wallet is off or that Phantom has site access on localhost.)
              </p>
              <button class="cta" id="sol-connect-phantom">Check again</button>`;
            $('sol-connect-phantom')?.addEventListener('click', connectPhantom);
        }
        window.open('https://phantom.com', '_blank');
        setStatus('no wallet detected');
        return;
    }
    try {
        // Some injected providers hang connect() forever when their popup
        // can't render — cap the wait so the UI doesn't stick on "Connecting…".
        const resp = await Promise.race([
            prov.connect(),
            new Promise((_, rej) => setTimeout(() => rej(new Error('connect timed out — wallet popup never appeared?')), 90000)),
        ]);
        wallet = prov;
        attachWallet(wallet);
        log(`connected ${wallet.publicKey.toBase58()} via ${isPhantom(prov) ? "Phantom" : "solana wallet"}`);
        setWalletChrome();
        checkCluster();
        await refreshAll().catch((e) => log('refresh failed: ' + e.message));
        resumeTracked().catch((e) => console.warn('resume tracking failed:', e));
    } catch (e) {
        log('connect failed: ' + e.message);
    }
}

async function disconnectPhantom() {
    try { await getSolanaProvider()?.disconnect(); } catch {}
    wallet = null;
    setWalletChrome();
    log('disconnected');
}

// ── Tabs ────────────────────────────────────────────────────────────────────
function wireTabs() {
    document.querySelectorAll('#sol-tabs .tab').forEach((btn) => {
        btn.addEventListener('click', () => switchSolTab(btn.dataset.solTab));
    });
}

// ── Mint flow ───────────────────────────────────────────────────────────────
function mintFeeRate() {
    return myVault ? 1 - Number(myVault.account.mintFeeBps) / 10000 : 1;
}
function burnRewardRate() {
    return myVault ? 1 - Number(myVault.account.burnRewardBps) / 10000 : 1;
}

let mintOverCapacity = false;

function updateMintEstimate() {
    const amt = parseFloat($('sol-mint-amount')?.value);
    const recv = $('sol-mint-receive');
    const rate = $('sol-mint-rate');
    const usd = $('sol-mint-usd');
    if (usd) usd.textContent = amt > 0 && xmrUsd ? `≈ $${(amt * xmrUsd).toFixed(2)}` : '';
    if (!myVault) { mintOverCapacity = false; if (rate) rate.textContent = 'Select a vault'; if (recv) recv.value = ''; return; }
    mintOverCapacity = false;
    if (amt > 0) {
        const out = amt * mintFeeRate();
        const reqW = xmrToWsxmrAtomic(amt);
        const cap = mintCapacity(myVault.account);
        if (reqW > cap.maxWsxmrAtomic) {
            mintOverCapacity = true;
            const capXmr = (Number(cap.maxWsxmrAtomic) / 1e8).toFixed(4);
            if (rate) rate.textContent = `⚠ exceeds vault capacity (~${capXmr} XMR max)`;
            if (rate) rate.style.color = 'var(--danger,#ff5470)';
        } else {
            if (rate) { rate.textContent = `~${out.toFixed(8)} wsXMR`; rate.style.color = ''; }
        }
        if (recv) recv.value = out.toFixed(8);
    } else {
        if (recv) recv.value = '';
        if (rate) { rate.textContent = '1 XMR → wsXMR (minus fee)'; rate.style.color = ''; }
    }
}

function updateBurnEstimate() {
    const amt = parseFloat($('sol-burn-amount')?.value);
    const recv = $('sol-burn-receive');
    const rate = $('sol-burn-rate');
    const usd = $('sol-burn-usd');
    if (usd) usd.textContent = amt > 0 && xmrUsd ? `≈ $${(amt * xmrUsd).toFixed(2)}` : '';
    if (!myVault) { if (rate) rate.textContent = 'Select a vault'; if (recv) recv.value = ''; return; }
    if (amt > 0) {
        // wsXMR is 1:1 XMR-backed; burn reward is paid in collateral on top.
        if (recv) recv.value = amt.toFixed(8);
        if (rate) rate.textContent = `~${amt.toFixed(8)} XMR + reward`;
    } else {
        if (recv) recv.value = '';
        if (rate) rate.textContent = '1 wsXMR → ~1 XMR';
    }
}

function updateActionButtons() {
    const mAmt = parseFloat($('sol-mint-amount')?.value);
    const bAmt = parseFloat($('sol-burn-amount')?.value);
    const sm = $('sol-start-mint');
    const sb = $('sol-start-burn');
    if (sm) {
        sm.disabled = !(mAmt > 0 && wallet && myVault) || mintOverCapacity;
        sm.textContent = !wallet ? 'Connect wallet'
            : !(mAmt > 0) ? 'Enter an amount'
            : mintOverCapacity ? 'Exceeds vault capacity'
            : 'Mint';
    }
    if (sb) {
        sb.disabled = burnInFlight || !(bAmt > 0 && wallet && myVault);
        sb.textContent = !wallet ? 'Connect wallet' : burnInFlight ? 'Submitting…' : !(bAmt > 0) ? 'Enter an amount' : 'Burn';
    }
    const cAmt = parseFloat($('sol-colp-amount')?.value);
    const co = $('sol-colp-open');
    if (co) {
        const ownVault = wallet && myVault && myVault.account.lpAddress?.equals?.(wallet.publicKey);
        co.disabled = !(cAmt > 0 && wallet && myVault) || !!ownVault;
        co.textContent = !wallet ? 'Connect wallet'
            : ownVault ? 'LPs fulfill requests below'
            : !(cAmt > 0) ? 'Enter an amount'
            : 'Request Co-LP Position';
    }
}

async function doMint() {
    const xmrAmt = BigInt(Math.round(parseFloat($('sol-mint-amount').value) * 1e12)); // XMR 12-dec atomic
    if (xmrAmt <= 0n) return;
    if (mintOverCapacity || xmrToWsxmrAtomic(parseFloat($('sol-mint-amount').value)) > mintCapacity(myVault.account).maxWsxmrAtomic) {
        log('mint blocked: amount exceeds vault collateral capacity');
        updateMintEstimate();
        updateActionButtons();
        return;
    }
    const vpda = myVault.pda;

    const secret = secrets.makeSecret();
    const id = pdas.mintRequestId(wallet.publicKey, vpda, xmrAmt, secret.commitment, await nextNonce());
    const pda = pdas.mintRequestPda(id, wallet.publicKey, program.programId);
    const idHex = Buffer.from(id).toString('hex');

    // pendingReturns must exist before settle paths credit it
    const pr = pendingReturns(wallet.publicKey);
    if (!(await conn.getAccountInfo(pr))) {
        log('creating pending-returns account…');
        await walletTx(program.methods.initializePendingReturns().accounts({
            owner: wallet.publicKey, pendingReturns: pr, systemProgram: SystemProgram.programId,
        }), wallet);
    }
    // finalize_mint requires the recipient wsXMR ATA to already exist.
    await ensureAta(cfg.wsxmrMint, wallet.publicKey).catch((e) => log('wsXMR ATA setup failed: ' + e.message));

    // Persist recovery material before broadcast. If the transaction lands but
    // confirmation times out, the mint can still be resumed safely after reload.
    mintState[idHex] = { secret, pda, id, createdAt: Date.now() };
    let mintSecretStorage;
    try {
        mintSecretStorage = await encryptSecretForStorage(Buffer.from(secret.secret).toString('hex'));
    } catch (e) {
        delete mintState[idHex];
        log('mint cancelled before broadcast — recovery secret could not be stored: ' + e.message);
        return;
    }
    localStorage.setItem('sol-mint-' + idHex, JSON.stringify({
        secretEncrypted: mintSecretStorage,
        secretStorage: mintSecretStorage.scheme,
        pda: pda.toBase58(), createdAt: Date.now(),
    }));
    syncSolanaSwap('mint', idHex, mintState[idHex], {
        state: 'evm-init', xmrAtomic: Number(xmrAmt), message: 'Submitting mint request…',
    });

    setStatus('initiating…');
    setStep('sol-mint', 0, 'Submitting mint request…');
    try {
        await walletTx(program.methods.initiateMint(
            new BN(xmrAmt.toString()), Array.from(secret.commitment),
            Array.from(secret.pubKey), Array.from(id),
            Number(myVault.account.mintFeeBps),
            new BN(myVault.account.mintGriefingDeposit.toString())
        ).accounts({
            initiator: wallet.publicKey, recipient: wallet.publicKey,
            vault: vpda, globalState: cfg.globalState, marketPool: cfg.marketPool, mintRequest: pda,
            griefingEscrow: cfg.solEscrow,
            initiatorPendingReturns: pr,
            systemProgram: SystemProgram.programId,
        }), wallet);
    } catch (e) {
        setStatus('failed');
        if (!/confirmation timeout/i.test(e.message)) {
            delete mintState[idHex];
            localStorage.removeItem('sol-mint-' + idHex);
            removeActiveSwap(storageRequestId(idHex));
            renderSolanaResumeBanner();
        }
        const msg = /6005|0x1775|InsufficientCollateral/i.test(e.message)
            ? 'initiate failed: InsufficientCollateral — vault free collateral cannot cover this mint. Lower the amount or wait for LP deposits.'
            : 'initiate failed: ' + e.message;
        log(msg);
        hideStep('sol-mint');
        return;
    }

    log('mint initiated — LP server should pick it up shortly');
    promptRecoveryBackup('mint', idHex);
    trackMint(idHex);
}


// Request secrets are encrypted at rest in browser storage, but browser storage
// can still be cleared. Right after initiation — the moment the secret becomes
// load-bearing — prompt the user to save the encrypted recovery export.
function promptRecoveryBackup(kind, idHex) {
    try {
        const flag = 'sol-backup-prompted-' + idHex;
        if (localStorage.getItem(flag)) return;
        localStorage.setItem(flag, '1');
        log(`${kind} secret is encrypted in this browser — save an emergency recovery export too`);
        setTimeout(() => {
            if (document.getElementById('sol-recovery-inline') || document.getElementById('sol-backup-nudge')) return;
            const host = $(kind === 'mint' ? 'sol-panel-mint' : 'sol-panel-burn') || $('solana-panel');
            if (!host) return;
            const nudge = document.createElement('div');
            nudge.id = 'sol-backup-nudge';
            nudge.className = 'recovery-export-inline';
            nudge.innerHTML = `
              <div class="label-row"><span>Emergency recovery backup</span><button type="button" class="mini" id="sol-backup-later">×</button></div>
              <div class="recovery-export-copy">This browser has the recovery secret encrypted locally, but browser storage can be cleared. Export an offline backup now or later from this panel.</div>
              <div class="recovery-export-actions">
                <button type="button" class="cta ghost" id="sol-backup-now">Back up recovery data</button>
                <button type="button" class="cta ghost" id="sol-backup-dismiss">Later</button>
              </div>`;
            host.appendChild(nudge);
            const dismiss = () => nudge.remove();
            nudge.querySelector('#sol-backup-later')?.addEventListener('click', dismiss);
            nudge.querySelector('#sol-backup-dismiss')?.addEventListener('click', dismiss);
            nudge.querySelector('#sol-backup-now')?.addEventListener('click', () => {
                nudge.remove();
                const exporter = kind === 'mint' ? exportMintRecovery : exportBurnRecovery;
                exporter().catch((e) => log(`${kind} recovery export unavailable: ${e.message}`));
            });
        }, 1200);
    } catch {}
}

function mintTerminal(status) {
    // keyCancelled/expiredReady are recovery states, not terminal states: the
    // LP can still publish its secret during the claim window, and afterwards
    // the user must reclaim the parked collateral before the request becomes
    // cancelled. Keep tracking both until the canonical terminal transition.
    return ['completed', 'cancelled'].includes(status);
}

function mintUiPriority(st) {
    const status = statusName(st.req?.status);
    if (status === 'keyCancelled' || status === 'expiredReady') return 0;
    if (status === 'ready' || status === 'secretRevealed') return 1;
    if (status === 'keyProvided') return 2;
    if (status === 'pending') return 3;
    return 9;
}

const SECRET_RACE_GRACE_SECONDS = 900;

function fmtWait(seconds) {
    const s = Math.max(0, Number(seconds) || 0);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    return h ? `${h}h ${m}m ${sec}s` : `${m}m ${sec}s`;
}

function mintRefundState(req, now = Math.floor(Date.now() / 1000)) {
    const status = statusName(req?.status);
    if (!['keyCancelled', 'expiredReady'].includes(status)) return null;
    const timeout = Number(req?.timeout?.toString?.() ?? req?.timeout ?? 0);
    const openAt = timeout + SECRET_RACE_GRACE_SECONDS;
    return {
        status,
        timeout,
        openAt,
        open: !!timeout && now >= openAt,
        remaining: Math.max(0, openAt - now),
        amount: toBig(req?.lockedCollateral),
        method: status === 'keyCancelled' ? 'reclaimParkedDeposit' : 'sweepUnclaimedExpiredMint',
    };
}

function updateMintRefundUi(idHex, req) {
    const row = $('sol-mint-refund-row');
    if (!row) return;
    const refund = mintRefundState(req);
    row.classList.toggle('hidden', !refund);
    if (!refund) return;
    const amount = `${fmtColl(refund.amount)} ${collSymbol()}`;
    const note = $('sol-mint-refund-note');
    const btn = $('sol-claim-mint-refund');
    if (btn) {
        btn.disabled = !refund.open;
        btn.textContent = refund.open
            ? `LP didn't respond: claim ${amount}`
            : `LP refund available in ${fmtWait(refund.remaining)}`;
    }
    if (note) {
        note.textContent = refund.open
            ? `The LP did not publish its secret in time. Claim ${amount} into pending returns, then withdraw using the pending-returns button. If the LP secret appears, the XMR recovery-key path below remains available.`
            : `The mint is in the LP secret-claim window. If the LP stays silent, you can claim ${amount} in ${fmtWait(refund.remaining)}; the countdown includes the secret-reveal race grace.`;
    }
}

function selectActiveMint() {
    const rows = Object.entries(mintState)
        .filter(([, st]) => st.req && !mintTerminal(statusName(st.req.status)));
    if (!rows.length) return null;
    rows.sort((a, b) => {
        const pa = mintUiPriority(a[1]) - mintUiPriority(b[1]);
        if (pa) return pa;
        const ta = Number(a[1].req?.timeout?.toString?.() || Number.MAX_SAFE_INTEGER);
        const tb = Number(b[1].req?.timeout?.toString?.() || Number.MAX_SAFE_INTEGER);
        return ta - tb;
    });
    return rows[0][0];
}

async function trackMint(idHex) {
    const st = mintState[idHex];
    // Stagger restored trackers: a browser with several historical requests
    // otherwise fires all account fetches in the same 3-second tick and trips
    // the public devnet RPC rate limit on page load.
    await sleep(400 + (parseInt(idHex.slice(0, 6), 16) % 2600));
    for (;;) {
        await sleep(8000);
        let req = null;
        try { req = await program.account.mintRequest.fetch(st.pda); } catch {}
        if (!req) {
            try {
                const saved = JSON.parse(localStorage.getItem(`sol-mint-${idHex}`) || '{}');
                if (['keyCancelled', 'expiredReady'].includes(saved.terminalStatus)) {
                    maybeShowSolMintRecovery(idHex, null).catch(() => {});
                }
            } catch {}
            continue;
        }
        st.req = req;
        const status = statusName(req.status);
        const previousStatus = st.lastStatus;
        st.lastStatus = status;
        const terminal = mintTerminal(status);
        if (terminal && !previousStatus) {
            markSolRequestTerminal('mint', idHex, status);
            if (status === 'keyCancelled' || status === 'expiredReady') {
                maybeShowSolMintRecovery(idHex, req).catch(() => {});
            }
            retireSolanaSwap('mint', idHex, st, { completed: status === 'completed' });
            const recoveryOutstanding = ['keyCancelled', 'expiredReady'].includes(status) && !st.mintRecoveryShown;
            if (!recoveryOutstanding) return;
        }
        const selected = selectActiveMint() || (terminal ? idHex : null);
        if (selected !== idHex) {
            if (terminal) return;
            continue;
        }
        let addr = null;
        if (!isZero32(req.lpPublicSpendKey) && !isZero32(req.lpPublicViewKey)) {
            const keyBindingValid = validateMintLpKeyBinding(
                bytesHex(req.lpPublicSpendKey),
                bytesHex(req.lpPublicViewKey),
                bytesHex(req.lpCommitment)
            );
            if (!keyBindingValid) {
                console.warn('[sol-mint] refusing LP keys: commitment/view-key binding mismatch');
                log('LP key binding mismatch — do not send XMR to this mint');
            } else try {
                addr = await computeDepositAddress(
                    bytesHex(req.userPublicKey),
                    bytesHex(req.lpPublicSpendKey),
                    bytesHex(req.lpPublicViewKey)
                );
            } catch (e) {
                console.warn('[sol-mint] local deposit address derivation failed:', e.message);
            }
        }
        if (!st.userPublicKeyHex && req.userPublicKey) {
            st.userPublicKeyHex = bytesHex(req.userPublicKey);
            st.lpPublicSpendKeyHex = bytesHex(req.lpPublicSpendKey);
            st.lpPublicViewKeyHex = bytesHex(req.lpPublicViewKey);
            updateSolMintStorage(idHex, {
                userPublicKeyHex: st.userPublicKeyHex,
                lpPublicSpendKeyHex: st.lpPublicSpendKeyHex,
                lpPublicViewKeyHex: st.lpPublicViewKeyHex,
            });
        }
        if (addr && st.depositAddress !== addr) {
            st.depositAddress = addr;
            updateSolMintStorage(idHex, { depositAddress: addr });
        }
        syncSolanaSwap('mint', idHex, st, { depositAddress: addr });

        // Step mapping: pending/keyProvided → send XMR (1); ready → LP confirms (2);
        // secretRevealed/completed → finalize (3).
        const stepIdx = ['completed'].includes(status) ? 3
            : status === 'secretRevealed' ? 3
            : status === 'ready' ? 2
            : (status === 'keyProvided' || status === 'pending') ? 1 : 0;
        setStep('sol-mint', stepIdx, `${status || '?'}${addr ? ` · deposit → ${short(addr, 10)}` : ''}`);
        setStatus(status || '?');
        updateMintRefundUi(idHex, req);

        // Deadline countdown from the on-chain timeout.
        const dl = $('sol-mint-deadline');
        if (dl && req.timeout) {
            const remain = Number(req.timeout.toString()) - Math.floor(Date.now() / 1000);
            dl.classList.toggle('hidden', remain <= 0);
            const tr = $('sol-mint-time-remaining');
            if (tr && remain > 0) {
                const h = Math.floor(remain / 3600), m = Math.floor((remain % 3600) / 60), s = remain % 60;
                tr.textContent = status === 'ready' || status === 'secretRevealed'
                    ? `Finalize window closes in ${h}h ${m}m ${s}s — reveal and finalize before then.`
                    : `Deposit window closes in ${h}h ${m}m ${s}s — send the exact XMR amount before then.`;
            }
            // Cancel becomes available once the request has timed out —
            // but never on terminal states (completed/cancelled).
            const cancelClosed = ['completed', 'cancelled', 'keyCancelled', 'expiredReady'].includes(status);
            const cancelAvailableAt = status === 'ready'
                ? Number(req.timeout.toString()) + SECRET_RACE_GRACE_SECONDS
                : Number(req.timeout.toString());
            $('sol-mint-cancel-row')?.classList.toggle('hidden',
                Math.floor(Date.now() / 1000) < cancelAvailableAt || cancelClosed);
        }

        // Deposit panel: address + QR once the LP posts keys.
        const dep = $('sol-mint-deposit');
        const showDep = !!(addr && !['completed', 'cancelled', 'keyCancelled', 'expiredReady'].includes(status));
        dep?.classList.toggle('hidden', !showDep);
        if (showDep) {
            const box = $('sol-deposit-addrbox');
            if (box && box.dataset.addr !== addr) {
                box.dataset.addr = addr;
                resetSolMintTxTracker();
                box.style.display = 'flex';
                box.style.flexDirection = 'column';
                box.style.gap = '12px';
                box.innerHTML = `
                  <span style="font-size:12px;word-break:break-all;color:var(--fg);line-height:1.6;letter-spacing:.01em">${escapeHtml(addr)}</span>
                  <button type="button" id="sol-copy-deposit"
                    style="display:flex;align-items:center;justify-content:center;gap:6px;width:100%;padding:7px 0;background:rgba(255,255,255,.05);border:1px solid var(--line);border-radius:6px;cursor:pointer;color:var(--muted);font-size:12px;font-family:inherit;transition:background .15s,border-color .15s,color .15s">
                    Copy address
                  </button>`;
                $('sol-copy-deposit')?.addEventListener('click', () => {
                    navigator.clipboard.writeText(addr).then(() => {
                        const cb = $('sol-copy-deposit');
                        if (cb) { cb.textContent = 'Copied!'; cb.style.color = 'var(--teal)'; }
                        setTimeout(() => { if (cb) { cb.textContent = 'Copy address'; cb.style.color = ''; } }, 2000);
                    }).catch(() => log('copy failed — select the address manually'));
                });
                const qr = $('sol-mint-qr');
                if (qr) {
                    qr.style.display = 'block';
                    qr.offsetHeight;
                    generateQr(qr, `monero:${addr}?tx_amount=${fmtXmr(req.xmrAmount)}`);
                }
            }
            const damt = $('sol-deposit-amount');
            if (damt) { damt.textContent = `${fmtXmr(req.xmrAmount)} XMR`; damt.style.display = 'block'; }
            const cs = $('sol-confirm-sent');
            if (cs && !cs.dataset.sent) cs.style.display = 'block';
        }

        // EVM parity: the user explicitly reveals — never auto-sign.
        // 'ready' → reveal+finalize; 'secretRevealed' → finalize only (retry path).
        if (status === 'ready' || status === 'secretRevealed') {
            const nowSec = Math.floor(Date.now() / 1000);
            const timeoutSec = Number(req.timeout?.toString?.() ?? req.timeout ?? 0);
            const revealExpired = status === 'ready' && timeoutSec
                && nowSec >= timeoutSec - SECRET_REVEAL_SAFETY_MARGIN_SECONDS;
            setStep('sol-mint', 3, revealExpired
                ? 'Reveal window expired — your XMR is recoverable after cancellation/expiry resolution'
                : status === 'ready'
                    ? 'LP confirmed receipt — reveal your secret to claim wsXMR'
                    : 'Secret revealed — finalize to receive wsXMR');
            const crow = $('sol-mint-claim-row');
            crow?.classList.toggle('hidden', !!revealExpired);
            const cbtn = $('sol-mint-claim');
            if (cbtn && !st.claiming) setSolClaimLabel(status === 'ready' ? 'Reveal secret & claim wsXMR' : 'Finalize mint — claim wsXMR');
            if (revealExpired) setStatus('expired — your XMR is recoverable; export recovery data');
        }
        if (status === 'completed') {
            stopSolMintTxTracker();
            markSolRequestTerminal('mint', idHex, status);
            $('sol-mint-claim-row')?.classList.add('hidden');
            setStep('sol-mint', 3, 'Completed — wsXMR delivered');
            setStatus('completed — wsXMR delivered');
            log(`mint ${idHex.slice(0, 8)} completed`);
            if (!st.celebrated && previousStatus && previousStatus !== 'completed') {
                st.celebrated = true;
                markSolRequestCelebrated('mint', idHex);
                showSolMintComplete(fmtWsxmr(req.wsxmrAmount));
            }
            retireSolanaSwap('mint', idHex, st, { completed: true });
            await refreshAll();
            return;
        }
        if (status === 'cancelled') {
            stopSolMintTxTracker();
            markSolRequestTerminal('mint', idHex, status);
            $('sol-mint-claim-row')?.classList.add('hidden');
            $('sol-mint-refund-row')?.classList.add('hidden');
            setStep('sol-mint', 2, 'Resolved: cancelled');
            setStatus('resolved: cancelled');
            log(`mint ${idHex.slice(0, 8)} resolved as cancelled`);
            retireSolanaSwap('mint', idHex, st);
            return;
        }
        if (['keyCancelled', 'expiredReady'].includes(status)) {
            stopSolMintTxTracker();
            $('sol-mint-claim-row')?.classList.add('hidden');
            const refund = mintRefundState(req);
            setStep('sol-mint', status === 'expiredReady' ? 3 : 2, refund?.open
                ? 'LP did not respond — collateral refund available'
                : 'Waiting out the LP secret-claim window');
            setStatus(refund?.open ? 'LP refund available' : 'LP refund pending');
            if (!st.mintRecoveryNoticeLogged) {
                st.mintRecoveryNoticeLogged = true;
                log(`mint ${idHex.slice(0, 8)} entered ${status}; watching for LP-secret publication and the refund deadline`);
            }
            maybeShowSolMintRecovery(idHex, req).catch(() => {});
        }
    }
}

// Build the workspace shell at module-evaluation time: the click wirings
// below are module-level statements that need the elements to exist already
// (initSolanaWorkspace re-invokes buildWorkspace, which is idempotent).
buildWorkspace();

// Permissionless cancel — only valid after request.timeout (see cancel_mint).
$('sol-cancel-mint')?.addEventListener('click', async () => {
    const active = Object.entries(mintState).find(([, st]) => st.req && !mintTerminal(statusName(st.req.status)) && !['keyCancelled', 'expiredReady'].includes(statusName(st.req.status)));
    if (!active || !wallet || !myVault) return;
    const [idHex, st] = active;
    try {
        const req = st.req;
        const lp = myVault.account.lpAddress;
        await walletTx(program.methods.cancelMint().accounts({
            caller: wallet.publicKey, vault: myVault.pda, globalState: cfg.globalState,
            marketPool: cfg.marketPool,
            mintRequest: st.pda,
            initiatorReturns: pendingReturns(req.initiator),
            wsxmrMint: cfg.wsxmrMint,
            recipientWsxmrAta: ataOf(cfg.wsxmrMint, req.recipient),
            lpWsxmrAta: ataOf(cfg.wsxmrMint, lp),
            collateralMint: cfg.collateralMint,
            vaultCollateralEscrow: pdas.vaultCollateralAtaPda(myVault.pda, program.programId),
            collateralEscrow: cfg.programCollateralVault,
            collateralTokenProgram: TOKEN_PROGRAM_ID,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
        }), wallet).then(() => log(`mint ${idHex.slice(0, 8)} cancelled`))
          .catch((e) => log('cancel failed: ' + e.message));
    } catch (e) { log('cancel error: ' + e.message); }
});

$('sol-claim-mint-refund')?.addEventListener('click', async () => {
    if (!wallet) return log('connect Phantom first');
    const now = Math.floor(Date.now() / 1000);
    const selectedId = selectActiveMint();
    const active = selectedId && mintState[selectedId]?.req && mintRefundState(mintState[selectedId].req, now)?.open
        ? [selectedId, mintState[selectedId]]
        : null;
    if (!active) return log('that LP refund is not currently available');
    const [idHex, st] = active;
    const req = st.req;
    const refund = mintRefundState(req, now);
    try {
        const method = refund.method === 'reclaimParkedDeposit'
            ? program.methods.reclaimParkedDeposit()
            : program.methods.sweepUnclaimedExpiredMint();
        await walletTx(method.accounts({
            caller: wallet.publicKey,
            vault: req.lpVault,
            globalState: cfg.globalState,
            mintRequest: st.pda,
            initiatorReturns: pendingReturns(req.initiator),
            ...collateralAccounts(req.lpVault),
            collateralTokenProgram: TOKEN_PROGRAM_ID,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
        }), wallet);
        log(`mint ${idHex.slice(0, 8)} LP-failure refund claimed — use pending returns withdrawal to receive ${fmtColl(refund.amount)} ${collSymbol()}`);
        const updated = await program.account.mintRequest.fetch(st.pda).catch(() => null);
        if (updated) st.req = updated;
        updateMintRefundUi(idHex, st.req);
        setWithdrawReturnsVisible(true);
        refreshAll().catch(() => {});
    } catch (e) {
        log(`mint refund failed: ${e.message}`);
    }
});

// EVM parity (_doFinalize): revealSecret and finalizeMint are separate user
// transactions. The retry path matters: if finalize fails after reveal, the
// request remains secretRevealed and the button becomes finalize-only.
$('sol-mint-claim')?.addEventListener('click', async () => {
    const selectedId = selectActiveMint();
    const active = selectedId ? [selectedId, mintState[selectedId]] : null;
    if (!active || !wallet || !active[1].req || !['ready', 'secretRevealed'].includes(statusName(active[1].req.status)) || active[1].claiming) return;
    const [idHex, st] = active;
    const btn = $('sol-mint-claim');
    st.claiming = true;
    if (btn) { btn.disabled = true; setSolClaimLabel('Working…'); }
    try {
        await hydrateTrackedSecret('mint', idHex, st);
        // Fresh status — reveal may already be on-chain from a prior attempt.
        let cur = await program.account.mintRequest.fetch(st.pda).catch(() => st.req);
        let curStatus = statusName(cur.status);
        if (curStatus !== 'ready' && curStatus !== 'secretRevealed') {
            throw new Error('mint status changed to ' + (curStatus || '?') + ' — cannot finalize');
        }
        const req = cur;
        const vaultAcc = await program.account.vault.fetch(req.lpVault).catch(() => myVault?.account);
        const lp = vaultAcc?.lpAddress || myVault?.account?.lpAddress;
        await ensureAta(cfg.wsxmrMint, wallet.publicKey);
        if (lp) await ensureAta(cfg.wsxmrMint, lp).catch(() => {});

        if (curStatus === 'ready') {
            const nowSec = Math.floor(Date.now() / 1000);
            const timeoutSec = Number(req.timeout?.toString?.() ?? req.timeout ?? 0);
            if (timeoutSec && nowSec >= timeoutSec - SECRET_REVEAL_SAFETY_MARGIN_SECONDS) {
                throw new Error('mint reveal window expired — do not reveal now. Your XMR is recoverable after the timeout path resolves; use Export recovery data.');
            }
            log(`mint ${idHex.slice(0, 8)} — revealing secret (step 1 of 2)`);
            if (btn) setSolClaimLabel('Reveal secret — sign 1/2');
            const revealSig = await walletTx(program.methods.revealSecret(Array.from(st.secret.secret))
                .accounts({ caller: wallet.publicKey, mintRequest: st.pda }), wallet, {
                    secretBearing: true,
                    secretDeadlineUnix: timeoutSec,
                });
            log(`secret revealed (${revealSig.slice(0, 12)}…) — finalizing mint`);
            cur = await program.account.mintRequest.fetch(st.pda).catch(() => cur);
            curStatus = statusName(cur.status);
        }

        if (curStatus !== 'secretRevealed') {
            throw new Error('secret reveal is not confirmed on-chain — cannot finalize yet');
        }

        if (btn) setSolClaimLabel('Finalize mint — sign 2/2');
        let finalizeSig = null;
        // Public devnet RPC endpoints can lag each other by a slot or two. The
        // reveal may be confirmed on one endpoint while the finalize simulation
        // reads the pre-reveal status from another, producing InvalidStatus
        // (6016). Re-read and retry briefly before surfacing a failure.
        for (let attempt = 1; attempt <= 5 && !finalizeSig; attempt++) {
            const fresh = await program.account.mintRequest.fetch(st.pda).catch(() => cur);
            const freshStatus = statusName(fresh.status);
            if (freshStatus === 'completed') {
                finalizeSig = 'already-finalized';
                break;
            }
            if (freshStatus !== 'secretRevealed') {
                if (freshStatus === 'ready' && attempt < 5) {
                    await sleep(2200);
                    continue;
                }
                throw new Error('mint status changed to ' + (freshStatus || '?') + ' — cannot finalize');
            }
            try {
                finalizeSig = await walletTx(program.methods.finalizeMint()
                    .accounts({
                        caller: wallet.publicKey,
                        vault: req.lpVault,
                        globalState: cfg.globalState,
                        marketPool: cfg.marketPool,
                        mintRequest: st.pda,
                        wsxmrMint: cfg.wsxmrMint,
                        recipientWsxmrAta: ataOf(cfg.wsxmrMint, req.recipient),
                        lpWsxmrAta: ataOf(cfg.wsxmrMint, lp),
                        pendingReturns: pendingReturns(req.initiator),
                        collateralMint: cfg.collateralMint,
                        vaultCollateralEscrow: pdas.vaultCollateralAtaPda(req.lpVault, program.programId),
                        collateralEscrow: cfg.programCollateralVault,
                        collateralTokenProgram: TOKEN_PROGRAM_ID,
                        tokenProgram: TOKEN_2022_PROGRAM_ID,
                        systemProgram: SystemProgram.programId,
                    }), wallet);
            } catch (e) {
                const after = await program.account.mintRequest.fetch(st.pda).catch(() => null);
                const afterStatus = after ? statusName(after.status) : null;
                if (afterStatus === 'completed') {
                    finalizeSig = 'already-finalized';
                    break;
                }
                if (/6016|InvalidStatus/i.test(e.message || '') && attempt < 5) {
                    await sleep(2200);
                    continue;
                }
                throw e;
            }
        }
        if (!finalizeSig) throw new Error('finalize did not confirm — retry from the resume panel');
        log(finalizeSig === 'already-finalized'
            ? `mint ${idHex.slice(0, 8)} already finalized — wsXMR delivered`
            : `mint ${idHex.slice(0, 8)} finalized — wsXMR delivered (${finalizeSig.slice(0, 12)}…)`);
        $('sol-mint-claim-row')?.classList.add('hidden');
        setStatus('completed');
        await refreshAll();
    } catch (e) {
        log('claim failed: ' + e.message);
        setStatus('claim failed — retry / resume available');
        // Refresh once so a successful reveal followed by a failed finalize is
        // represented as finalize-only rather than asking the user to reveal again.
        try { st.req = await program.account.mintRequest.fetch(st.pda); } catch {}
    } finally {
        st.claiming = false;
        if (btn) { btn.disabled = false; setSolClaimLabel('Reveal secret & claim wsXMR'); }
    }
});

$('sol-reset-mint')?.addEventListener('click', () => {
    const hasActive = Object.values(mintState).some((st) => st.req && !['completed', 'cancelled'].includes(statusName(st.req.status)));
    if (hasActive && !window.confirm('This only hides the local panel. It does NOT cancel the on-chain mint or recover XMR. Export recovery data first if needed. Continue?')) return;
    hideStep('sol-mint');
    $('sol-mint-deposit')?.classList.add('hidden');
    $('sol-mint-deadline')?.classList.add('hidden');
    $('sol-mint-cancel-row')?.classList.add('hidden');
    $('sol-mint-refund-row')?.classList.add('hidden');
    $('sol-mint-claim-row')?.classList.add('hidden');
    setStatus('—');
});

let solMintTxPoll = null;
let solMintTxChecking = false;

function stopSolMintTxTracker() {
    if (solMintTxPoll) clearInterval(solMintTxPoll);
    solMintTxPoll = null;
}

function resetSolMintTxTracker() {
    stopSolMintTxTracker();
    const cs = $('sol-confirm-sent');
    if (cs) {
        delete cs.dataset.sent;
        cs.disabled = false;
        cs.textContent = "I've sent — track my transaction";
        cs.style.display = 'block';
    }
    $('sol-mint-tx-checker')?.classList.add('hidden');
    const input = $('sol-mint-tx-input');
    const result = $('sol-mint-tx-result');
    if (input) input.value = '';
    if (result) result.innerHTML = '';
}

async function checkSolMintTxStatus() {
    const input = $('sol-mint-tx-input');
    const result = $('sol-mint-tx-result');
    if (!input || !result || solMintTxChecking) return;
    const txHash = input.value.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(txHash)) {
        result.innerHTML = '<span style="color:#f87171">Invalid txid — Monero transaction hashes are 64 hex characters, without 0x.</span>';
        return;
    }
    solMintTxChecking = true;
    result.innerHTML = '<span style="color:var(--text-muted)">Checking transaction…</span>';
    try {
        const { getMoneroRpc } = await import('../moneroRpc.js?v=3.98');
        const tx = await getMoneroRpc().verifyTransaction(txHash);
        const REQUIRED = MONERO_CONFIG.confirmations || 20;
        if (!tx?.found) {
            result.innerHTML = '<span style="color:#f87171">Transaction not found yet. If you just broadcast it, wait a few seconds and try again.</span>';
            return;
        }
        const confirmations = Number(tx.confirmations || 0);
        const activeMintId = selectActiveMint();
        if (activeMintId && tx.blockHeight && mintState[activeMintId]) {
            mintState[activeMintId].moneroTxHeight = Number(tx.blockHeight);
            updateSolMintStorage(activeMintId, { moneroTxHeight: Number(tx.blockHeight) });
        }
        const confirmed = confirmations >= REQUIRED;
        const status = tx.inPool
            ? 'In mempool (0 confirmations)'
            : confirmed ? 'Confirmed — LP can credit this deposit' : `Confirming — ${confirmations}/${REQUIRED} confirmations`;
        const statusColor = tx.inPool ? 'var(--text-muted)' : confirmed ? 'var(--teal)' : 'var(--accent-orange)';
        const blockHeight = Number.isSafeInteger(Number(tx.blockHeight)) ? Number(tx.blockHeight) : 0;
        result.innerHTML = `
          <div style="display:flex;justify-content:space-between;gap:8px"><span style="color:var(--text-muted)">Status</span><span style="color:${statusColor}">${escapeHtml(status)}</span></div>
          ${blockHeight ? `<div style="display:flex;justify-content:space-between;gap:8px"><span style="color:var(--text-muted)">Block</span><span>${blockHeight}</span></div>` : ''}
          <div style="display:flex;justify-content:space-between;gap:8px"><span style="color:var(--text-muted)">Required</span><span>${confirmations} / ${REQUIRED} confirmations</span></div>
          <div style="margin-top:6px"><a href="https://moneroblocks.info/search/${txHash}" target="_blank" rel="noopener" style="color:var(--teal);text-decoration:none;font-size:11px">View on moneroblocks.info ↗</a></div>`;
    } catch (e) {
        result.innerHTML = `<span style="color:#f87171">Could not check transaction: ${escapeHtml(e.message || String(e))}</span>`;
    } finally {
        solMintTxChecking = false;
    }
}

function startSolMintTxTracking() {
    stopSolMintTxTracker();
    checkSolMintTxStatus();
    solMintTxPoll = setInterval(checkSolMintTxStatus, 30000);
}

$('sol-confirm-sent')?.addEventListener('click', () => {
    // No on-chain action — the LP server detects the XMR deposit. This only
    // opens the optional transaction tracker for user feedback.
    const el = $('sol-confirm-sent');
    if (el) {
        el.dataset.sent = '1';
        el.style.display = 'none';
    }
    $('sol-mint-tx-checker')?.classList.remove('hidden');
    const checkBtn = $('sol-mint-tx-check');
    const input = $('sol-mint-tx-input');
    if (checkBtn && !checkBtn.dataset.wired) {
        checkBtn.dataset.wired = '1';
        checkBtn.addEventListener('click', startSolMintTxTracking);
    }
    if (input && !input.dataset.wired) {
        input.dataset.wired = '1';
        input.addEventListener('keydown', (ev) => {
            if (ev.key === 'Enter') startSolMintTxTracking();
        });
    }
    input?.focus();
    log('LP deposit scan is automatic — paste your txid here only if you want live confirmation status');
});

// (deposit copy button is rendered dynamically inside #sol-deposit-addrbox)

function setSolClaimLabel(text) {
    const btn = $('sol-mint-claim');
    const label = btn?.querySelector('.claim-text');
    if (label) label.textContent = text;
    else if (btn) btn.textContent = text;
}

function updateSolMintStorage(idHex, patch) {
    try {
        const key = `sol-mint-${idHex}`;
        const raw = localStorage.getItem(key);
        if (!raw) return;
        const data = JSON.parse(raw);
        Object.assign(data, patch);
        localStorage.setItem(key, JSON.stringify(data));
    } catch {}
}

function updateSolBurnStorage(idHex, patch) {
    try {
        const key = `sol-burn-${idHex}`;
        const raw = localStorage.getItem(key);
        if (!raw) return;
        const data = JSON.parse(raw);
        Object.assign(data, patch);
        localStorage.setItem(key, JSON.stringify(data));
    } catch {}
}

function markSolRequestCelebrated(kind, idHex) {
    try {
        const key = `sol-${kind}-${idHex}`;
        const raw = localStorage.getItem(key);
        if (!raw) return;
        const data = JSON.parse(raw);
        data.celebrated = true;
        localStorage.setItem(key, JSON.stringify(data));
    } catch {}
}

function markSolRequestTerminal(kind, idHex, status) {
    try {
        const key = `sol-${kind}-${idHex}`;
        const raw = localStorage.getItem(key);
        if (!raw) return;
        const data = JSON.parse(raw);
        data.terminalStatus = status;
        localStorage.setItem(key, JSON.stringify(data));
    } catch {}
}

function showSolMintComplete(amount) {
    showSharedMintComplete(amount, 'sol-panel-mint');
}

function showSolBurnComplete(amount) {
    showSharedBurnComplete(amount, 'sol-panel-burn');
}

// Render embedded Solana claim keys. Solana secrets are canonical little-endian
// scalar bytes. burnSweep.combineSpendKeys expects big-endian user input, so the
// user secret is byte-reversed; lpSecretIsLe=true tells the shared helper that
// the LP secret is already little-endian. The burn view key is the user secret
// because requestBurn currently uses the same user public key as spend+view pub.
async function showSolBurnClaimKeys(idHex, { interactive = false } = {}) {
    const st = burnState[idHex];
    if (!st) throw new Error('burn state not found in this browser');
    await hydrateTrackedSecret('burn', idHex, st, { interactive });
    const req = st.req || await program.account.burnRequest.fetch(st.pda);
    if (!req || isZero32(req.revealedSecret)) {
        throw new Error('LP has not revealed the burn secret yet');
    }
    const userLe = Buffer.from(burnSecretBytes(st)).toString('hex');
    const lpLe = bytesHex(req.revealedSecret);
    const keys = {
        spendKey: combineSpendKeys('0x' + reverseHexBytes(userLe), '0x' + lpLe, true),
        viewKey: userLe,
    };
    if (!st.sharedAddress) {
        st.sharedAddress = await computeBurnAddress(
            bytesHex(req.userPublicKey), bytesHex(req.userViewKey), bytesHex(req.lpPublicSpendKey)
        );
        updateSolBurnStorage(idHex, { sharedAddress: st.sharedAddress });
    }
    // Render immediately with any locally saved height. The daemon-derived
    // fallback can touch slow public Monero nodes, so it fills in the height
    // asynchronously instead of delaying access to the keys themselves.
    const quickRestoreHeight = st.moneroTxHeight
        ? Math.max(0, st.moneroTxHeight - 5)
        : Math.max(0, Number(st.restoreHeight || st.scanCursor || 0));
    renderSolBurnClaimPanel(keys, quickRestoreHeight, st.sharedAddress || '');
    inferSolBurnRestoreHeight(st, req).then((restoreHeight) => {
        if (restoreHeight > 0 && restoreHeight !== quickRestoreHeight) {
            updateSolBurnStorage(idHex, { restoreHeight });
            renderSolBurnClaimPanel(keys, restoreHeight, st.sharedAddress || '');
        }
    }).catch(() => {});
    if (!st.claimKeysLogged) {
        st.claimKeysLogged = true;
        log(`burn ${idHex.slice(0, 8)} claim keys ready — import them into a Monero wallet to sweep the XMR`);
    }
}

async function inferSolBurnRestoreHeight(st, req) {
    if (st.moneroTxHeight) return Math.max(0, st.moneroTxHeight - 5);
    const saved = Number(st.restoreHeight || st.scanCursor || 0);
    if (saved > 0) return saved;
    // Burns created before tx-height persistence need a fallback. Once the LP
    // proposes, the program resets `deadline` to proposal_time + 7200s and the
    // LP sends the XMR immediately after that proposal. Estimate the proposal
    // time from the on-chain deadline, convert elapsed time to Monero blocks
    // (~2min/block), and add a safety margin. Earlier-than-necessary is safe;
    // it only makes wallet sync scan a few extra blocks.
    try {
        const { getMoneroRpc } = await import('../moneroRpc.js?v=3.98');
        const tip = await getMoneroRpc().getHeight();
        const deadline = Number(toBig(req?.deadline));
        const proposedAt = deadline - 7200; // BURN_COMMIT_TIMEOUT in the program
        const now = Math.floor(Date.now() / 1000);
        let blocksBack = 500; // ~16h fallback when deadline is unavailable
        if (deadline > 0 && proposedAt > 0 && proposedAt < now) {
            blocksBack = Math.ceil((now - proposedAt) / 120) + 20;
        }
        return Math.max(0, tip - Math.max(30, blocksBack));
    } catch {
        return 0;
    }
}

function renderSolBurnClaimPanel(keys, restoreHeight, sharedAddress) {
    const panel = $('sol-burn-claim-panel');
    if (!panel) return;
    const restoreText = restoreHeight > 0 ? String(restoreHeight) : '';
    panel.innerHTML = `
      <div class="burn-keys-fallback-header">
        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;color:var(--amber)"><path d="M12 2L15.09 8.26L22 9.27L17 14.14L18.18 21.02L12 17.77L5.82 21.02L7 14.14L2 9.27L8.91 8.26L12 2Z"/></svg>
        <span>Claim your XMR</span>
      </div>
      <p class="burn-keys-fallback-desc">Import these keys into a Monero wallet (Monero GUI or Feather) using <strong>Restore from keys</strong>. This is a non-deterministic wallet: enter the primary address, spend key, view key, and restore height together.</p>
      <div class="burn-keys-fallback-keys">
        <div class="burn-key-row"><label>Primary Address (shared)</label><div class="burn-key-copy"><input type="text" value="${escapeHtml(sharedAddress)}" readonly><button class="btn-copy-sm" data-sol-copy="${escapeHtml(sharedAddress)}">Copy</button></div></div>
        <div class="burn-key-row"><label>Private Spend Key</label><div class="burn-key-copy"><input type="password" value="${escapeHtml(keys.spendKey)}" readonly><button class="btn-copy-sm" data-sol-copy="${escapeHtml(keys.spendKey)}">Copy</button></div></div>
        <div class="burn-key-row"><label>Private View Key</label><div class="burn-key-copy"><input type="password" value="${escapeHtml(keys.viewKey)}" readonly><button class="btn-copy-sm" data-sol-copy="${escapeHtml(keys.viewKey)}">Copy</button></div></div>
        <div class="burn-key-row"><label>Restore Height</label><div class="burn-key-copy"><input type="text" value="${escapeHtml(restoreText)}" readonly><button class="btn-copy-sm" data-sol-copy="${escapeHtml(restoreText)}">Copy</button></div></div>
      </div>
      <p class="burn-keys-fallback-desc" style="margin-top:12px">After importing and sweeping the XMR, you can hide this local panel. Export recovery data first if you have not saved the keys anywhere else.</p>`;
    panel.classList.remove('hidden');
    panel.querySelectorAll('[data-sol-copy]').forEach((btn) => {
        btn.addEventListener('click', async () => {
            await navigator.clipboard.writeText(btn.getAttribute('data-sol-copy') || '');
            btn.textContent = 'Copied!';
            setTimeout(() => { btn.textContent = 'Copy'; }, 1600);
        });
    });
}

// ── Mint XMR recovery after LP-secret publication ───────────────────────────
// KeyCancelled→abandon and ExpiredReady→claim paths publish the LP secret in
// transaction calldata. That secret is the deposit's private view key and half
// of its shared spend key, so the user can recover the XMR even though the mint
// can no longer finalize. The calldata parser is the exact shared implementation
// used by the LP server's crash recovery.
async function inferSolMintRestoreHeight(st, req) {
    if (st.moneroTxHeight) return Math.max(0, Number(st.moneroTxHeight) - 5);
    const saved = Number(st.restoreHeight || st.scanCursor || 0);
    if (saved > 0) return saved;
    try {
        const { getMoneroRpc } = await import('../moneroRpc.js?v=3.98');
        const tip = await getMoneroRpc().getHeight();
        const now = Math.floor(Date.now() / 1000);
        const createdSec = st.createdAt ? Math.floor(Number(st.createdAt) / 1000) : 0;
        const blocksBack = createdSec
            ? Math.ceil(Math.max(0, now - createdSec) / 120) + 20
            : 800; // conservative multi-day fallback for legacy local entries
        return Math.max(0, tip - Math.max(30, blocksBack));
    } catch {
        return 0;
    }
}

function renderSolMintClaimPanel(keys, restoreHeight, depositAddress, signature) {
    const panel = $('sol-mint-claim-panel');
    if (!panel) return;
    const restoreText = restoreHeight > 0 ? String(restoreHeight) : '';
    panel.innerHTML = `
      <div class="burn-keys-fallback-header">
        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;color:var(--amber)"><path d="M12 2L15.09 8.26L22 9.27L17 14.14L18.18 21.02L12 17.77L5.82 21.02L7 14.14L2 9.27L8.91 8.26L12 2Z"/></svg>
        <span>Recover your mint deposit XMR</span>
      </div>
      <p class="burn-keys-fallback-desc">The LP secret was published on-chain${signature ? ` in transaction <code>${escapeHtml(signature.slice(0, 20))}…</code>` : ''}. Import these keys into a Monero wallet (Monero GUI or Feather) using <strong>Restore from keys</strong>, then sweep the deposit back to your own wallet.</p>
      <div class="burn-keys-fallback-keys">
        <div class="burn-key-row"><label>Deposit Address (shared)</label><div class="burn-key-copy"><input type="text" value="${escapeHtml(depositAddress)}" readonly><button class="btn-copy-sm" data-sol-copy="${escapeHtml(depositAddress)}">Copy</button></div></div>
        <div class="burn-key-row"><label>Private Spend Key</label><div class="burn-key-copy"><input type="password" value="${escapeHtml(keys.spendKey)}" readonly><button class="btn-copy-sm" data-sol-copy="${escapeHtml(keys.spendKey)}">Copy</button></div></div>
        <div class="burn-key-row"><label>Private View Key</label><div class="burn-key-copy"><input type="password" value="${escapeHtml(keys.viewKey)}" readonly><button class="btn-copy-sm" data-sol-copy="${escapeHtml(keys.viewKey)}">Copy</button></div></div>
        <div class="burn-key-row"><label>Restore Height</label><div class="burn-key-copy"><input type="text" value="${escapeHtml(restoreText)}" readonly><button class="btn-copy-sm" data-sol-copy="${escapeHtml(restoreText)}">Copy</button></div></div>
      </div>
      <div style="display:flex;gap:8px;margin-top:12px">
        <button class="cta ghost" id="sol-mint-recovery-hide" style="flex:1">I imported/swept the keys — hide</button>
      </div>`;
    panel.classList.remove('hidden');
    panel.querySelectorAll('[data-sol-copy]').forEach((btn) => {
        btn.addEventListener('click', async () => {
            await navigator.clipboard.writeText(btn.getAttribute('data-sol-copy') || '');
            btn.textContent = 'Copied!';
            setTimeout(() => { btn.textContent = 'Copy'; }, 1600);
        });
    });
}

async function maybeShowSolMintRecovery(idHex, req) {
    const st = mintState[idHex];
    if (!st || st.mintRecoveryRunning || st.mintRecoveryShown) return;
    if (st.mintRecoveryNextRetryAt && st.mintRecoveryNextRetryAt > Date.now()) return;
    st.mintRecoveryRunning = true;
    try {
        await hydrateTrackedSecret('mint', idHex, st, { interactive: false });
        const userSec = burnSecretBytes(st);
        if (!userSec || userSec.length !== 32) {
            log(`mint ${idHex.slice(0, 8)} XMR recovery needs the user secret from this browser or a recovery export`);
            return;
        }
        const found = await secretRecovery.recoverSecretFromTxHistory({
            connection: conn,
            programId: program.programId,
            pda: st.pda,
            instructionNames: ['claim_griefing_deposit', 'abandon_key_provided_mint'],
            limit: 50,
        });
        if (!found?.secret) {
            st.mintRecoveryNextRetryAt = Date.now() + 30000;
            log(`mint ${idHex.slice(0, 8)} is cancelled/expired; waiting for the LP-secret publication needed for XMR recovery`);
            return;
        }
        const userLe = bytesHex(userSec);
        const lpLe = bytesHex(found.secret);
        const keys = {
            spendKey: combineSpendKeys('0x' + reverseHexBytes(userLe), '0x' + lpLe, true),
            viewKey: lpLe,
        };
        let depositAddress = st.depositAddress;
        if (!depositAddress) {
            const userPubHex = req?.userPublicKey ? bytesHex(req.userPublicKey) : st.userPublicKeyHex;
            const lpSpendHex = req?.lpPublicSpendKey ? bytesHex(req.lpPublicSpendKey) : st.lpPublicSpendKeyHex;
            const lpViewHex = req?.lpPublicViewKey ? bytesHex(req.lpPublicViewKey) : st.lpPublicViewKeyHex;
            if (!userPubHex || !lpSpendHex || !lpViewHex) {
                throw new Error('deposit public keys unavailable — cannot reconstruct the shared address locally');
            }
            depositAddress = await computeDepositAddress(userPubHex, lpSpendHex, lpViewHex);
            st.depositAddress = depositAddress;
        }
        const restoreHeight = await inferSolMintRestoreHeight(st, req);
        updateSolMintStorage(idHex, {
            depositAddress,
            restoreHeight,
            lpSecretRecovered: true,
            lpSecretRecoveryTx: found.signature,
        });
        renderSolMintClaimPanel(keys, restoreHeight, depositAddress, found.signature);
        $('sol-mint-recovery-hide')?.addEventListener('click', () => {
            updateSolMintStorage(idHex, { mintRecoveryHidden: true });
            $('sol-mint-claim-panel')?.classList.add('hidden');
        }, { once: true });
        st.mintRecoveryShown = true;
        log(`mint ${idHex.slice(0, 8)} XMR recovery keys ready — import them into a Monero wallet`);
    } catch (e) {
        st.mintRecoveryNextRetryAt = Date.now() + 30000;
        if (e?.code === 'SECRET_STORE_PASSWORD_REQUIRED') {
            log(`mint ${idHex.slice(0, 8)} XMR recovery is ready for inspection — unlock the password-protected recovery secret in Browser recovery security`);
        } else {
            log(`mint ${idHex.slice(0, 8)} recovery scan failed: ${e.message}`);
        }
    } finally {
        st.mintRecoveryRunning = false;
    }
}

function showSolBurnCompletedUi(idHex, { interactive = false } = {}) {
    setStep('sol-burn', 4, 'Completed — import the XMR claim keys below; collateral reward is in pending returns.');
    setSolBurnLoading(null);
    $('sol-burn-verify')?.classList.add('hidden');
    $('sol-burn-deadline')?.classList.add('hidden');
    setStatus('completed — claim XMR keys');
    return showSolBurnClaimKeys(idHex, { interactive });
}

// ── Recovery export ─────────────────────────────────────────────────────────
// Not a seed vault replacement — this is the emergency per-request bundle the
// user can import into Monero tooling or give to a recovery procedure. It is
// intentionally explicit because the secret material is sensitive.
function latestTracked(stateObj) {
    const entries = Object.entries(stateObj);
    return entries.length ? entries[entries.length - 1] : null;
}

function secretHexFromState(st) {
    const sec = burnSecretBytes(st);
    return sec ? Array.from(sec, (b) => b.toString(16).padStart(2, '0')).join('') : null;
}

async function encryptRecoveryBundle(bundle, password) {
    const enc = new TextEncoder();
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const keyMaterial = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
    const key = await crypto.subtle.deriveKey(
        { name: 'PBKDF2', salt, iterations: 250000, hash: 'SHA-256' },
        keyMaterial,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt']
    );
    const plaintext = enc.encode(JSON.stringify(bundle));
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext));
    return {
        format: 'wrapsynth-solana-recovery-v1',
        encrypted: true,
        cipher: 'AES-256-GCM',
        kdf: { name: 'PBKDF2-SHA256', iterations: 250000, saltBase64: bytesToBase64(salt) },
        ivBase64: bytesToBase64(iv),
        ciphertextBase64: bytesToBase64(ciphertext),
        metadata: {
            chain: bundle.chain,
            type: bundle.type,
            requestId: bundle.requestId,
            mintRequestPda: bundle.mintRequestPda || null,
            burnRequestPda: bundle.burnRequestPda || null,
        },
        decryptionNotes: 'Decrypt ciphertextBase64 with AES-256-GCM using a PBKDF2-SHA256 key derived from the export password, saltBase64, and 250000 iterations.',
    };
}

function recoveryExportHost(bundle) {
    const kind = String(bundle?.type || '').startsWith('burn') ? 'burn' : 'mint';
    return $(`sol-panel-${kind}`) || $('solana-panel') || document.body;
}

function renderRecoveryPayloadPanel(panel, title, bundle, payload) {
    const text = JSON.stringify(payload, null, 2);
    panel.innerHTML = `
      <div class="label-row"><span>${escapeHtml(title)}</span><button type="button" class="mini" id="sol-recovery-close">×</button></div>
      <div class="recovery-export-warning">
        ${payload.encrypted
            ? 'This export is encrypted with the export password you just entered.'
            : 'This is a plaintext emergency export. Anyone with this file may be able to recover or steal funds.'}
        It contains secret Monero key material — store it offline and do not share it. The user secret alone is not always sufficient;
        recovery also uses the public LP key and any secret revealed on-chain, as described in the bundle.
      </div>
      <textarea readonly>${escapeHtml(text)}</textarea>
      <div class="recovery-export-actions">
        <button type="button" class="cta ghost" id="sol-recovery-copy">Copy JSON</button>
        <button type="button" class="cta ghost" id="sol-recovery-download">Download file</button>
      </div>`;
    panel.querySelector('#sol-recovery-close')?.addEventListener('click', () => panel.remove());
    panel.querySelector('#sol-recovery-copy')?.addEventListener('click', () => {
        navigator.clipboard.writeText(text).then(() => log('recovery JSON copied')).catch(() => log('copy failed — select the text manually'));
    });
    panel.querySelector('#sol-recovery-download')?.addEventListener('click', () => {
        const blob = new Blob([text], { type: 'application/json' });
        const a = document.createElement('a');
        const requestPart = (bundle.requestId || bundle.requests?.[0]?.requestId || 'multi').slice(0, 12);
        a.href = URL.createObjectURL(blob);
        a.download = `wrapsynth-solana-${bundle.type}-${requestPart}-recovery.json`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    });
}

function showRecoveryExport(title, bundle) {
    document.getElementById('sol-recovery-inline')?.remove();
    const host = recoveryExportHost(bundle);
    const panel = document.createElement('div');
    panel.id = 'sol-recovery-inline';
    panel.className = 'recovery-export-inline';
    panel.innerHTML = `
      <div class="label-row"><span>${escapeHtml(title)}</span><button type="button" class="mini" id="sol-recovery-cancel">×</button></div>
      <div class="recovery-export-copy">
        Choose how to protect this emergency recovery export. Password encryption is recommended; this password protects only the exported file and is independent from browser recovery security. Plaintext export is available only after explicit acknowledgement.
      </div>
      <input id="sol-recovery-export-password" type="password" autocomplete="new-password" placeholder="Password for this export file (minimum 8 characters)"
        style="width:100%;box-sizing:border-box;background:var(--input);color:var(--fg);border:1px solid var(--line);border-radius:8px;padding:9px 10px;font-size:13px" />
      <label style="display:flex;gap:8px;align-items:flex-start;font-size:12px;color:var(--muted);line-height:1.45;margin-top:9px">
        <input id="sol-recovery-plain-ack" type="checkbox" style="margin-top:2px" />
        <span>I understand a plaintext export exposes secret recovery material to anyone who obtains the file.</span>
      </label>
      <div id="sol-recovery-export-error" class="secret-store-error" style="display:none"></div>
      <div class="recovery-export-actions">
        <button type="button" class="cta ghost" id="sol-recovery-encrypted">Create encrypted export</button>
        <button type="button" class="cta ghost" id="sol-recovery-plaintext" disabled>Plaintext export</button>
      </div>`;
    host.appendChild(panel);
    panel.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });

    const passwordInput = panel.querySelector('#sol-recovery-export-password');
    const plaintextAck = panel.querySelector('#sol-recovery-plain-ack');
    const plaintextBtn = panel.querySelector('#sol-recovery-plaintext');
    const encryptedBtn = panel.querySelector('#sol-recovery-encrypted');
    const error = panel.querySelector('#sol-recovery-export-error');
    const showError = (text) => {
        error.textContent = text;
        error.style.display = text ? 'block' : 'none';
    };
    panel.querySelector('#sol-recovery-cancel')?.addEventListener('click', () => panel.remove());
    plaintextAck.addEventListener('change', () => { plaintextBtn.disabled = !plaintextAck.checked; });

    encryptedBtn.addEventListener('click', async () => {
        const password = passwordInput.value;
        if (password.length < 8) {
            showError('Use at least 8 characters, or explicitly choose plaintext export below.');
            return;
        }
        showError('');
        encryptedBtn.disabled = true;
        encryptedBtn.textContent = 'Encrypting…';
        try {
            const payload = await encryptRecoveryBundle(bundle, password);
            renderRecoveryPayloadPanel(panel, title, bundle, payload);
        } catch (e) {
            encryptedBtn.disabled = false;
            encryptedBtn.textContent = 'Create encrypted export';
            showError('Could not encrypt the export: ' + e.message);
        }
    });

    plaintextBtn.addEventListener('click', () => {
        if (!plaintextAck.checked) return;
        renderRecoveryPayloadPanel(panel, title, bundle, {
            ...bundle,
            encrypted: false,
            warning: 'plaintext emergency export — protect this file',
        });
    });
}

async function buildMintRecoveryBundle(idHex, st) {
    await hydrateTrackedSecret('mint', idHex, st);
    const req = st.req || await program.account.mintRequest.fetch(st.pda).catch(() => null);
    let depositAddress = null;
    if (req && !isZero32(req.lpPublicSpendKey)) {
        try {
            depositAddress = await computeDepositAddress(bytesHex(req.userPublicKey), bytesHex(req.lpPublicSpendKey), bytesHex(req.lpPublicViewKey));
        } catch {}
    }
    return {
        version: 1,
        chain: `solana-${cfg.raw.cluster || 'devnet'}`,
        type: 'mint',
        requestId: idHex,
        mintRequestPda: st.pda.toBase58(),
        status: req ? statusName(req.status) : 'unknown',
        xmrAmountAtomic: req?.xmrAmount?.toString?.() || null,
        wsxmrAmountAtomic: req?.wsxmrAmount?.toString?.() || null,
        timeoutUnix: req?.timeout?.toString?.() || null,
        userSecretHexLittleEndian: secretHexFromState(st),
        userPublicKeyHex: req ? bytesHex(req.userPublicKey) : null,
        lpPublicSpendKeyHex: req && !isZero32(req.lpPublicSpendKey) ? bytesHex(req.lpPublicSpendKey) : null,
        lpPublicViewKeyHex: req && !isZero32(req.lpPublicViewKey) ? bytesHex(req.lpPublicViewKey) : null,
        depositAddress,
        programId: program.programId.toBase58(),
        vault: req?.lpVault?.toBase58?.() || myVault?.pda?.toBase58?.() || null,
        recoveryNotes: [
            'Mint deposits use shared spend key userSecret+lpSecret and LP-viewable view key lpSecret.',
            'If the mint completed or the LP secret was otherwise revealed on-chain, combine both secrets mod l to sweep the deposit.',
            'Do not share this file while the request is active.',
        ],
    };
}

async function exportMintRecovery() {
    const entries = Object.entries(mintState);
    if (!entries.length) return log('no mint request to export');
    // Never silently select one of several tracked swaps: a backup of the wrong
    // request is a backup you don't have. One request keeps the legacy single
    // shape; several export together so none is dropped.
    if (entries.length === 1) {
        const [idHex, st] = entries[0];
        return showRecoveryExport('Mint recovery data', await buildMintRecoveryBundle(idHex, st));
    }
    const bundles = [];
    for (const [idHex, st] of entries) bundles.push(await buildMintRecoveryBundle(idHex, st));
    showRecoveryExport(`Mint recovery data (${bundles.length} requests)`, {
        version: 2,
        chain: bundles[0].chain,
        type: 'mint-multi',
        requests: bundles,
        recoveryNotes: ['This bundle contains every mint tracked in this browser — each entry is independently sufficient for its own recovery.'],
    });
}

async function buildBurnRecoveryBundle(idHex, st) {
    await hydrateTrackedSecret('burn', idHex, st);
    const req = st.req || await program.account.burnRequest.fetch(st.pda).catch(() => null);
    let sharedAddress = st.sharedAddress || null;
    if (!sharedAddress && req && !isZero32(req.lpPublicSpendKey)) {
        try {
            sharedAddress = await computeBurnAddress(bytesHex(req.userPublicKey), bytesHex(req.userViewKey), bytesHex(req.lpPublicSpendKey));
        } catch {}
    }
    return {
        version: 1,
        chain: `solana-${cfg.raw.cluster || 'devnet'}`,
        type: 'burn',
        requestId: idHex,
        burnRequestPda: st.pda.toBase58(),
        status: req ? statusName(req.status) : 'unknown',
        xmrAmountAtomic: req?.xmrAmount?.toString?.() || null,
        wsxmrAmountAtomic: req?.wsxmrAmount?.toString?.() || null,
        deadlineUnix: req?.deadline?.toString?.() || null,
        userSecretHexLittleEndian: secretHexFromState(st),
        userPublicKeyHex: req ? bytesHex(req.userPublicKey) : null,
        userViewKeyHex: req ? bytesHex(req.userViewKey) : null,
        lpPublicSpendKeyHex: req && !isZero32(req.lpPublicSpendKey) ? bytesHex(req.lpPublicSpendKey) : null,
        lpRevealedSecretHex: req && !isZero32(req.revealedSecret) ? bytesHex(req.revealedSecret) : null,
        sharedAddress,
        lpMoneroTxHash: st.moneroTxHash || null,
        programId: program.programId.toBase58(),
        vault: req?.lpVault?.toBase58?.() || myVault?.pda?.toBase58?.() || null,
        recoveryNotes: [
            'Burn payouts use shared spend key userSecret+lpSecret and the user view key.',
            'Once the LP reveals lpSecret in finalize_burn/settle_burn, combine both secrets mod l to sweep the shared XMR.',
            'Do not share this file while the request is active.',
        ],
    };
}

async function exportBurnRecovery() {
    const entries = Object.entries(burnState);
    if (!entries.length) return log('no burn request to export');
    if (entries.length === 1) {
        const [idHex, st] = entries[0];
        return showRecoveryExport('Burn recovery data', await buildBurnRecoveryBundle(idHex, st));
    }
    const bundles = [];
    for (const [idHex, st] of entries) bundles.push(await buildBurnRecoveryBundle(idHex, st));
    showRecoveryExport(`Burn recovery data (${bundles.length} requests)`, {
        version: 2,
        chain: bundles[0].chain,
        type: 'burn-multi',
        requests: bundles,
        recoveryNotes: ['This bundle contains every burn tracked in this browser — each entry is independently sufficient for its own recovery.'],
    });
}

$('sol-export-mint')?.addEventListener('click', () => {
    exportMintRecovery().catch((e) => log('mint recovery export unavailable: ' + e.message));
});
$('sol-export-burn')?.addEventListener('click', () => {
    exportBurnRecovery().catch((e) => log('burn recovery export unavailable: ' + e.message));
});

// ── Burn flow ───────────────────────────────────────────────────────────────
function actualVaultDebtAtomic(v) {
    return toBig(v?.normalizedDebt) * globalDebtIndex / DEBT_INDEX_PRECISION;
}

function minimumBurnAtomic(v) {
    let min = MIN_BURN_ATOMIC;
    const configured = toBig(v?.minBurnAmount);
    if (configured > min) min = configured;
    const share = actualVaultDebtAtomic(v) / MAX_BURN_REQUESTS_PER_VAULT;
    if (share > min) min = share;
    return min;
}

async function warnIfMarketExitUnavailable() {
    if (!marketPoolState) return true;
    const price = ammSettlementPriceNow();
    if (price) return true;
    return window.confirm('The pool has no usable 24h average price yet. If the LP does not pay this burn, the SOL-at-pool-price exit will NOT be available; your fallback will be the wsXMR refund (or par only if the LP never proposes). Continue with the burn?');
}

async function doBurn() {
    if (burnInFlight) return log('burn submission already in progress');
    burnInFlight = true;
    updateActionButtons();
    try { await doBurnInner(); } finally {
        burnInFlight = false;
        updateActionButtons();
    }
}

async function doBurnInner() {
    const wsxmrAmt = BigInt(Math.round(parseFloat($('sol-burn-amount').value) * 1e8));
    if (wsxmrAmt <= 0n) return;
    const minBurn = minimumBurnAtomic(myVault?.account);
    if (wsxmrAmt < minBurn) {
        log(`below minimum burn: ${fmtWsxmr(minBurn)} wsXMR (largest of protocol minimum, vault minimum, and vault debt ÷ 50)`); return;
    }
    // One account read is enough here: a missing wsXMR ATA is definitionally a
    // zero balance, so there is no reason to create it before rejecting the burn.
    // The old tokenBal()+ensureAta() pair doubled the RPC pressure exactly when
    // public devnet was already rate-limiting the browser.
    const userAta = ataOf(cfg.wsxmrMint, wallet.publicKey);
    let bal = 0n;
    try {
        const ataInfo = await conn.getAccountInfo(userAta);
        if (ataInfo) bal = BigInt(unpackAccount(userAta, ataInfo, TOKEN_2022_PROGRAM_ID).amount.toString());
    } catch (e) {
        setStatus('rpc busy');
        log('rpc busy reading wsXMR balance — wait a few seconds and retry');
        return;
    }
    if (wsxmrAmt > bal) { log(`insufficient wsXMR — balance ${fmtWsxmr(bal)}`); return; }
    const vpda = myVault.pda;

    // Kicked/frozen vaults use the atomic par redemption path (N1/N2): the
    // interactive burn flow is closed during liquidation, so wsXMR is burned
    // and par collateral paid out in a single transaction with nothing left
    // in flight.
    if (myVault.account.kickActive || myVault.account.frozen) {
        const userCollateralAta = getAssociatedTokenAddressSync(cfg.collateralMint, wallet.publicKey, true, TOKEN_PROGRAM_ID);
        const pre = [wsol.ensureCollateralAtaInstruction(wallet.publicKey, wallet.publicKey, cfg.collateralMint)];
        const post = wsol.unwrapSolInstructions(wallet.publicKey, cfg.collateralMint);
        setStatus('redeeming…');
        setSolBurnLoading('Redeeming collateral…', 'The vault is in liquidation — burning wsXMR for pro-rata capped collateral (up to par) atomically.');
        try {
            await walletTx(program.methods.redeemPar(new BN(wsxmrAmt.toString())).accounts({
                user: wallet.publicKey,
                vault: vpda,
                globalState: cfg.globalState,
                marketPool: cfg.marketPool,
                auction: myVault.account.kickActive ? auctionPda(vpda) : null,
                wsxmrMint: cfg.wsxmrMint,
                userWsxmrAta: userAta,
                collateralMint: cfg.collateralMint,
                vaultCollateralEscrow: vaultCollateralAta(vpda),
                userCollateralAta,
                collateralTokenProgram: TOKEN_PROGRAM_ID,
                tokenProgram: TOKEN_2022_PROGRAM_ID,
            }).preInstructions(pre).postInstructions(post), wallet);
            setStatus('redeemed');
            hideStep('sol-burn');
            log(`redeemed ${fmtWsxmr(wsxmrAmt)} wsXMR from the liquidating vault (pro-rata capped up to par) — collateral is in your wallet`);
        } catch (e) {
            setStatus('failed');
            hideStep('sol-burn');
            log('par redemption failed: ' + e.message);
        }
        return;
    }

    if (!(await warnIfMarketExitUnavailable())) {
        setStatus('burn cancelled');
        log('burn cancelled before signing — pool-price SOL exit is unavailable');
        return;
    }

    const secret = secrets.makeSecret();
    const tryRequest = async (nonce) => {
        const id = pdas.burnRequestId(wallet.publicKey, vpda, wsxmrAmt, nonce);
        const pda = pdas.burnRequestPda(id, wallet.publicKey, program.programId);
        // H2 (Fourfold audit): persist the burn secret BEFORE broadcast. A
        // confirmation timeout does not mean non-inclusion — the transaction
        // may land after the client throws, and request_burn burns wsXMR
        // immediately, so a secret that only exists post-confirmation can
        // leave the user with neither wsXMR, XMR, nor recovery ability.
        // Persisting inside tryRequest also covers the nonce-retry path: if
        // the first broadcast actually landed, its entry exists too.
        const earlyHex = Buffer.from(id).toString('hex');
        if (!localStorage.getItem('sol-burn-' + earlyHex)) {
            const earlySecretStorage = await encryptSecretForStorage(Buffer.from(secret.secret).toString('hex'));
            localStorage.setItem('sol-burn-' + earlyHex, JSON.stringify({
                secretEncrypted: earlySecretStorage,
                secretStorage: earlySecretStorage.scheme,
                pda: pda.toBase58(),
                createdAt: Date.now(),
            }));
        }
        await walletTx(program.methods.requestBurn(
            new BN(wsxmrAmt.toString()), Array.from(secret.commitment),
            Array.from(secret.pubKey), Array.from(secret.pubKey), Array.from(id),
            Number(myVault.account.burnRewardBps)
        ).accounts({
            user: wallet.publicKey, vault: vpda, globalState: cfg.globalState, marketPool: cfg.marketPool, burnRequest: pda,
            userPendingReturns: pendingReturns(wallet.publicKey),
            wsxmrMint: cfg.wsxmrMint, userWsxmrAta: userAta,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
        }), wallet);
        return { id, pda };
    };

    const idHexOf = (id) => Buffer.from(id).toString('hex');
    let req;
    setStatus('requesting…');
    setStep('sol-burn', 0, 'Submitting burn request…');
    setSolBurnLoading('Submitting burn request…', 'Creating the burn request and locking wsXMR on Solana.');
    try {
        req = await tryRequest(await nextNonce());
    } catch (e) {
        if (!/InvalidBurnRequest|0x1778/.test(e.message)) {
            setStatus('failed'); log('burn request failed: ' + e.message); hideStep('sol-burn'); return;
        }
        log('nonce raced — retrying with fresh request id');
        try { req = await tryRequest(await nextNonce()); }
        catch (e2) { setStatus('failed'); log('burn retry failed: ' + e2.message); hideStep('sol-burn'); return; }
    }

    const idHex = idHexOf(req.id);
    burnState[idHex] = { secret, pda: req.pda, id: req.id, createdAt: Date.now() };
    // tryRequest already persisted this exact secret before broadcast. Reuse
    // that ciphertext rather than encrypting again after the transaction lands.
    let burnSecretRecord = null;
    try { burnSecretRecord = JSON.parse(localStorage.getItem('sol-burn-' + idHex) || 'null'); } catch {}
    if (!burnSecretRecord?.secretEncrypted) {
        const burnSecretStorage = await encryptSecretForStorage(Buffer.from(secret.secret).toString('hex'));
        burnSecretRecord = {
            secretEncrypted: burnSecretStorage,
            secretStorage: burnSecretStorage.scheme,
        };
    }
    localStorage.setItem('sol-burn-' + idHex, JSON.stringify({
        ...burnSecretRecord,
        pda: req.pda.toBase58(),
    }));
    syncSolanaSwap('burn', idHex, burnState[idHex], {
        state: 'lp-propose', wsxmrAtomic: Number(wsxmrAmt), message: 'Waiting for LP proposal…',
    });
    log('burn requested — waiting for LP proposal');
    promptRecoveryBackup('burn', idHex);
    trackBurn(idHex);
}

function burnSecretBytes(st) {
    const sec = st?.secret?.secret ?? st?.secret;
    if (!sec) return null;
    if (typeof sec === 'string') return Uint8Array.from(Buffer.from(sec.replace(/^0x/, ''), 'hex'));
    if (sec instanceof Uint8Array) return sec;
    return Uint8Array.from(sec);
}

function setBurnScanStatus(text, danger = false) {
    const el = $('sol-burn-scan-status');
    if (el) {
        el.textContent = text;
        el.style.color = danger ? 'var(--error,#ff5f5f)' : 'var(--muted)';
    }
    setSolBurnLoading(text, danger
        ? 'The detected Monero payout is time-locked and is not a valid payment. Do not confirm receipt.'
        : 'Remote-node assisted Monero scan in progress with your burn view key. Remote nodes are not consensus proof; receipt confirmation is never automatic. Verify independently before confirming.');
}

function updateBurnManualButton(st, minConf = MONERO_CONFIG.confirmations || 20) {
    const btn = $('sol-burn-confirm-manual');
    const note = $('sol-burn-manual-note');
    if (!btn) return;
    const verified = !!st?.paymentVerified;
    const confs = Number(st?.paymentConfirmations || 0);
    const inPool = !!st?.paymentInPool;
    const requiredConfsReached = verified && !inPool && confs >= minConf;
    const earlySafe = !isMainnet() && verified && !inPool && confs >= 2;
    btn.classList.toggle('ghost', !(earlySafe || requiredConfsReached));
    btn.disabled = !!st?.timeLockedPayment;
    if (st?.timeLockedPayment) {
        btn.textContent = 'Time-locked payout detected — do not confirm';
        if (note) {
            note.style.color = 'var(--error,#ff5f5f)';
            note.textContent = `SECURITY WARNING: payout ${st.timeLockedPayment.txid || ''} has a nonzero Monero unlock_time. It is not spendable and must not be confirmed. Wait for a valid unlocked payment or contact support.`;
        }
    } else if (isMainnet()) {
        if (requiredConfsReached) {
            btn.textContent = `Remote-node evidence available — confirm receipt (${confs}/${minConf} confirmations)`;
            if (note) {
                note.style.color = 'var(--teal)';
                note.textContent = 'Remote nodes agree the payment reached the configured mainnet confirmation depth. This is not trustless consensus proof — confirm only after independent verification.';
            }
        } else {
            btn.textContent = 'I verified the XMR independently — confirm receipt';
            if (note) {
                note.style.color = 'var(--warning,#f5a623)';
                note.textContent = `Mainnet burn confirmation is manual and final. Remote-node evidence is not consensus proof; press this button only after verifying the exact payout in your own wallet/node.`;
            }
        }
    } else if (earlySafe) {
        btn.textContent = `Remote-node evidence available — confirm receipt (${confs}/${minConf} confirmations)`;
        if (note) {
            note.style.color = 'var(--teal)';
            note.textContent = `Payment and amount were reported consistently by multiple remote Monero nodes with ${confs} confirmation${confs === 1 ? '' : 's'}. This is remote-node assisted evidence, not consensus proof; verify independently before confirming.`;
        }
    } else if (verified) {
        btn.textContent = inPool
            ? 'Payment seen in mempool — confirm at your risk'
            : `Remote-node evidence (${confs}/${minConf}) — confirm at your risk`;
        if (note) {
            note.style.color = 'var(--warning,#f5a623)';
            note.textContent = 'Remote nodes report the payment, but it has fewer than 2 confirmations. Waiting is safer; manual confirmation is final.';
        }
    } else {
        btn.textContent = 'I verified the XMR independently — confirm receipt';
        if (note) {
            note.style.color = 'var(--warning,#f5a623)';
            note.textContent = 'Manual confirmation is final. Confirm only after independently checking the exact payment in your own Monero wallet/node.';
        }
    }
}

async function confirmSolBurn(idHex, source = 'verified') {
    const st = burnState[idHex];
    if (!wallet || !st || st.confirming || st.confirmed) return;
    st.confirming = true;
    try {
        const cur = await program.account.burnRequest.fetch(st.pda);
        const curStatus = statusName(cur.status);
        if (curStatus !== 'proposed') {
            log(`burn ${idHex.slice(0, 8)} is ${curStatus || '?'} — confirmation skipped`);
            return;
        }
        log(`burn ${idHex.slice(0, 8)} — submitting on-chain receipt confirmation (${source}) ` +
            `[target: request ${idHex.slice(0, 16)}…, shared address ${(st.sharedAddress || '?').slice(0, 12)}…, ` +
            `payment tx ${st.moneroTxHash ? st.moneroTxHash.slice(0, 12) + '…' : 'none detected'}, ` +
            `verified=${!!st.paymentVerified}, confs=${st.paymentConfirmations || 0}]`);
        const sig = await walletTx(program.methods.confirmMoneroLock().accounts({
            user: wallet.publicKey, burnRequest: st.pda, globalState: cfg.globalState,
        }), wallet);
        st.confirmed = true;
        st.moneroConfirmedSig = sig;
        log(`burn ${idHex.slice(0, 8)} receipt confirmed (${sig.slice(0, 12)}…) — waiting for LP finalize`);
        setStep('sol-burn', 2, 'Receipt confirmed — waiting for LP finalize.');
        setSolBurnLoading('Receipt confirmed — waiting for LP finalize…', 'The LP now reveals its secret on-chain. Once finalized, the claim keys can sweep the shared XMR.');
    } catch (e) {
        log('burn confirmation failed: ' + e.message);
        setBurnScanStatus('confirmation failed — retry after the payment is independently verified');
    } finally {
        st.confirming = false;
    }
}

// Remote-node assisted daemon verification ported in simplified form from the
// EVM burn flow. Daemon responses are not consensus proofs; they only help the
// user inspect the payment. The LP payout pays the shared address whose view
// key is the user's burn secret (Solana secrets are already little-endian scalar bytes).
async function startBurnVerifier(idHex) {
    const st = burnState[idHex];
    if (!st || st.verifyRunning || st.confirmed) return;
    if (st.verifyNextRetryAt && st.verifyNextRetryAt > Date.now()) return;
    st.verifyRunning = true;
    try {
        const [{ getMoneroRpc, shuffledUrls }, verifyMod] = await Promise.all([
            import('../moneroRpc.js?v=3.98'),
            import('../moneroVerify.js?v=3.98'),
        ]);
        const moneroRpc = getMoneroRpc();
        const daemonUrl = await moneroRpc.getConnectedUrl();
        await hydrateTrackedSecret('burn', idHex, st, { interactive: false });
        const secretBytes = burnSecretBytes(st);
        if (!secretBytes || secretBytes.length !== 32) throw new Error('missing burn secret for verification');
        const viewKeyLe = Array.from(secretBytes, (b) => b.toString(16).padStart(2, '0')).join('');
        const minConf = MONERO_CONFIG.confirmations || 20;
        const expectedAtomic = BigInt(st.req?.xmrAmount?.toString?.() ?? 0);

        if (!st.scanCursor) {
            const tip = await moneroRpc.getHeight();
            st.scanCursor = Math.max(0, tip - 150); // enough for a resumed burn within the commit window
            if (!st.restoreHeight) st.restoreHeight = st.scanCursor;
            updateSolBurnStorage(idHex, { scanCursor: st.scanCursor, restoreHeight: st.restoreHeight });
        }

        while (!st.confirmed) {
            // trackBurn already polls the Solana account. Reusing that state here
            // avoids a second account fetch every Monero-verification iteration,
            // which matters on rate-limited public devnet RPC endpoints.
            const cur = st.req;
            if (!cur || statusName(cur.status) !== 'proposed') return;

            if (!st.moneroTxHash) {
                const tip = await moneroRpc.getHeight();
                if (tip <= st.scanCursor) {
                    setBurnScanStatus(`scanning for LP payment… current height ${tip.toLocaleString()}`);
                    await sleep(10000);
                    continue;
                }
                setBurnScanStatus(`scanning Monero blocks ${st.scanCursor.toLocaleString()} → ${(tip - 1).toLocaleString()} for LP payment…`);
                const matches = await verifyMod.scanBlocksForPayment(
                    daemonUrl, st.scanCursor, tip - 1, st.sharedAddress, viewKeyLe
                );
                // Never advance the persistent cursor over incompletely scanned
                // ranges — silent fetch failures would permanently skip blocks.
                if (!matches.incomplete) {
                    st.scanCursor = tip;
                    updateSolBurnStorage(idHex, { scanCursor: st.scanCursor });
                } else {
                    setBurnScanStatus('scan incomplete (remote node fetch failures) — retrying the same range');
                    await sleep(10000);
                    continue;
                }
                if (!matches.length) {
                    setBurnScanStatus('no LP payment found yet — waiting for the next Monero block');
                    await sleep(10000);
                    continue;
                }
                // Evaluate ALL candidates, not just the first: an unlocked dust
                // output must not suppress the time-lock warning, and a locked
                // dust output must not hide a valid spendable payment.
                const spendable = matches.spendableCandidates || matches.filter((c) => !c.timeLocked);
                const locked = matches.lockedCandidates || matches.filter((c) => c.timeLocked);
                const sufficient = expectedAtomic > 0n
                    ? spendable.filter((c) => BigInt(c.amount?.toString?.() ?? 0) >= expectedAtomic)
                    : spendable;
                if (locked.length && !sufficient.length) {
                    const lk = locked[0];
                    st.timeLockedPayment = { txid: lk.txid, height: lk.height, unlockTime: lk.unlockTime };
                    updateSolBurnStorage(idHex, { scanCursor: st.scanCursor, timeLockedPayment: st.timeLockedPayment });
                    updateBurnManualButton(st, minConf);
                    setBurnScanStatus(`SECURITY WARNING: LP payment ${short(lk.txid, 8)} is time-locked (unlock_time ${lk.unlockTime}) — do not confirm`, true);
                    log(`burn ${idHex.slice(0, 8)} rejected time-locked LP payment candidate: ${lk.txid.slice(0, 12)}…`);
                    await sleep(10000);
                    continue;
                }
                if (!spendable.length) {
                    setBurnScanStatus('no spendable LP payment found yet — waiting for the next Monero block');
                    await sleep(10000);
                    continue;
                }
                const m = sufficient[0] || spendable[0];
                st.timeLockedPayment = null;
                st.moneroTxHash = m.txid;
                st.moneroTxHeight = m.height;
                updateSolBurnStorage(idHex, { moneroTxHash: m.txid, moneroTxHeight: m.height, scanCursor: st.scanCursor, timeLockedPayment: null });
                log(`burn ${idHex.slice(0, 8)} LP payment candidate found: ${m.txid.slice(0, 12)}… at height ${m.height}`);
            }

            const configuredNodes = MONERO_CONFIG.publicNodes?.[MONERO_CONFIG.networkType] || [];
            const nodes = shuffledUrls([daemonUrl, ...configuredNodes]).slice(0, 4);
            const res = await verifyMod.verifyTxPaysAddressQuorum(nodes, st.moneroTxHash, st.sharedAddress, viewKeyLe, 2);
            if (res.timeLocked) {
                st.timeLockedPayment = { txid: st.moneroTxHash, unlockTime: res.unlockTime };
                st.paymentVerified = false;
                st.paymentConfirmations = Number(res.confirmations || 0);
                st.paymentInPool = !!res.inPool;
                updateSolBurnStorage(idHex, { timeLockedPayment: st.timeLockedPayment });
                updateBurnManualButton(st, minConf);
                setBurnScanStatus(`SECURITY WARNING: LP payment is time-locked (unlock_time ${res.unlockTime}) — do not confirm`, true);
                await sleep(10000);
                continue;
            }
            const amountSufficient = res.amount != null && BigInt(res.amount.toString()) >= expectedAtomic;
            const amountXmr = res.amount != null ? (Number(res.amount) / 1e12).toFixed(8) : 'unknown';
            st.paymentVerified = !!(res.found && amountSufficient);
            st.paymentConfirmations = Number(res.confirmations || 0);
            st.paymentInPool = !!res.inPool;
            if (st.timeLockedPayment && !res.timeLocked) {
                st.timeLockedPayment = null;
                updateSolBurnStorage(idHex, { timeLockedPayment: null });
            }
            updateBurnManualButton(st, minConf);
            if (!res.found) {
                setBurnScanStatus(`payment tx ${short(st.moneroTxHash, 8)} seen but output is not confirmed yet`);
            } else if (!amountSufficient) {
                setBurnScanStatus(`payment amount ${amountXmr} XMR is below expected ${fmtXmr(expectedAtomic)} XMR — do not confirm`);
            } else if (res.inPool) {
                setBurnScanStatus(`verified ${amountXmr} XMR in mempool — waiting for confirmations (0/${minConf})`);
            } else if ((res.confirmations || 0) < minConf) {
                const confs = res.confirmations || 0;
                setBurnScanStatus(confs >= 2
                    ? `verified ${amountXmr} XMR — ${confs}/${minConf} confirmations · remote-node evidence only; verify independently before confirming`
                    : `verified ${amountXmr} XMR — ${confs}/${minConf} confirmations`);
            } else {
                setBurnScanStatus(`remote nodes report ${amountXmr} XMR with ${res.confirmations}/${minConf} confirmations — verify independently, then confirm manually`);
            }
            await sleep(10000);
        }
    } catch (e) {
        console.warn('[sol-burn] verifier error:', e);
        if (e?.code === 'SECRET_STORE_PASSWORD_REQUIRED') {
            setBurnScanStatus('password-protected burn secret locked — unlock it in Browser recovery security to use remote-node assisted scanning; manual verification in your own wallet remains available');
        } else {
            setBurnScanStatus('remote-node assisted Monero verification unavailable — use your own Monero wallet/node and confirm manually only after verifying payment');
        }
        st.verifyNextRetryAt = Date.now() + 30000;
    } finally {
        st.verifyRunning = false;
    }
}

const BURN_FINALIZE_GRACE_SECONDS = 600;
const BURN_CHOICE_WINDOW_SECONDS = 86400;
const SLASH_CLAIM_EXPIRY_SECONDS = 180 * 86400;
const ABANDONED_CLAIM_WINDOW_SECONDS = 30 * 86400;
const MIN_BURN_ATOMIC = 1_000_000n;
const MAX_BURN_REQUESTS_PER_VAULT = 50n;
const burnDeadlineOf = (req) => Number(req?.deadline?.toString?.() ?? req?.deadline ?? 0);
const burnAuctionClaimOf = (req) => toBig(req?.auctionSlashClaim ?? req?.auction_slash_claim ?? 0);

function ammSettlementPriceNow() {
    if (!marketPoolState) return 0n;
    const now = Math.floor(Date.now() / 1000);
    try {
        const accrued = accruePoolLocal(marketPoolState, now);
        return minWindowPrice(accrued, now);
    } catch {
        return 0n;
    }
}

function marketSettlementQuote(req) {
    const requestPrice = toBig(req?.ammPriceAtRequest ?? req?.amm_price_at_request ?? 0);
    if (!requestPrice) return null;
    const currentPrice = ammSettlementPriceNow();
    const price = currentPrice && currentPrice < requestPrice ? currentPrice : requestPrice;
    const amount = toBig(req?.wsxmrAmount);
    const atMarket = amount * price / WSXMR_UNIT * 9_900n / BPS_DENOMINATOR;
    const parCap = amount * toBig(req?.thresholdAtRequest ?? req?.threshold_at_request ?? 0) / WSXMR_UNIT;
    return {
        requestPrice,
        currentPrice,
        price,
        payout: atMarket < parCap ? atMarket : parCap,
    };
}

function burnRecoveryFlags(req, now = Math.floor(Date.now() / 1000)) {
    const status = statusName(req?.status);
    const deadline = burnDeadlineOf(req);
    const expired = !!deadline && now >= deadline;
    const slashClaim = burnAuctionClaimOf(req);
    const quote = marketSettlementQuote(req);
    return {
        status,
        deadline,
        expired,
        forceSettle: status === 'requested' && expired,
        resolveProposal: status === 'proposed' && expired,
        marketSettle: status === 'proposed' && expired && !!quote && now < deadline + BURN_CHOICE_WINDOW_SECONDS,
        marketQuote: quote,
        marketChoiceDeadline: deadline ? deadline + BURN_CHOICE_WINDOW_SECONDS : 0,
        claimSlashed: ((status === 'committed' && expired && now >= deadline + BURN_FINALIZE_GRACE_SECONDS)
            || (status === 'slashed' && slashClaim > 0n)) && now < deadline + SLASH_CLAIM_EXPIRY_SECONDS,
        reclaimAbandoned: status === 'cancelled' && !!req?.abandoned && expired && now < deadline + ABANDONED_CLAIM_WINDOW_SECONDS,
        auctionSlashClaim: slashClaim,
    };
}

function burnTerminal(req) {
    const status = statusName(req?.status);
    if (status === 'completed') return true;
    if (status === 'cancelled') return !req?.abandoned;
    if (status === 'slashed') return burnAuctionClaimOf(req) === 0n;
    return false;
}

function burnRecoveryCopy(flags) {
    if (flags.reclaimAbandoned) {
        return 'The LP abandoned this proposed burn. Reclaiming re-mints your wsXMR, but reveals your key half on-chain so the LP can sweep the shared XMR output back. This claim expires 30 days after the confirmation deadline.';
    }
    if (flags.claimSlashed) {
        return 'The LP did not finalize this burn. Claiming pays the par collateral amount to your pending returns and reveals your key half so the LP can sweep the shared XMR output back.';
    }
    if (flags.marketSettle) {
        const q = flags.marketQuote;
        return `The LP proposal was never confirmed. You can either take back wsXMR or claim about ${fmtColl(q?.payout || 0n)} ${collSymbol()} at the pool's weakest average price (1% discount, capped at par). The collateral choice is only offered for 24h after the confirmation deadline; after that the LP may abandon and the wsXMR refund is the remaining exit.`;
    }
    if (flags.forceSettle) {
        return 'The LP never proposed this burn before the deadline. You may either abort to re-mint wsXMR or force-settle for par collateral in pending returns.';
    }
    return '';
}

function selectedBurnRecovery(kind = null) {
    const now = Math.floor(Date.now() / 1000);
    const flagFor = {
        force: 'forceSettle',
        slash: 'claimSlashed',
        abandoned: 'reclaimAbandoned',
        market: 'marketSettle',
    }[kind];
    return Object.entries(burnState).find(([, st]) => {
        if (!st?.req) return false;
        const f = burnRecoveryFlags(st.req, now);
        return flagFor ? f[flagFor] : (f.forceSettle || f.resolveProposal || f.marketSettle || f.claimSlashed || f.reclaimAbandoned);
    }) || null;
}

async function burnVaultLp(req) {
    const vaultAcc = await program.account.vault.fetch(req.lpVault).catch(() => null);
    return vaultAcc?.lpAddress || myVault?.account?.lpAddress || null;
}

async function runBurnRecovery(idHex, st, kind) {
    if (!wallet) return log('connect Phantom first');
    const req = st.req || await program.account.burnRequest.fetch(st.pda);
    st.req = req;
    const vault = req.lpVault;
    try {
        if (kind !== 'force') await hydrateTrackedSecret('burn', idHex, st);
        if (kind === 'force') {
            await walletTx(program.methods.forceSettleBurn().accounts({
                caller: wallet.publicKey,
                vault,
                globalState: cfg.globalState,
                burnRequest: st.pda,
                userPendingReturns: pendingReturns(wallet.publicKey),
                collateralMint: cfg.collateralMint,
                vaultCollateralEscrow: vaultCollateralAta(vault),
                collateralEscrow: cfg.programCollateralVault,
                collateralTokenProgram: TOKEN_PROGRAM_ID,
                tokenProgram: TOKEN_2022_PROGRAM_ID,
                systemProgram: SystemProgram.programId,
            }), wallet);
            log(`burn ${idHex.slice(0, 8)} force-settled — par collateral is in pending returns`);
        } else if (kind === 'slash') {
            const secret = burnSecretBytes(st);
            if (!secret || secret.length !== 32) throw new Error('missing burn secret in this browser — export/recover first');
            const vaultLp = await burnVaultLp(req);
            if (!vaultLp) throw new Error('vault LP address unavailable');
            if (!window.confirm('Claiming slashed collateral reveals your burn key half on-chain so the LP can sweep the shared XMR output back. Continue?')) return;
            await walletTx(program.methods.claimSlashedCollateral(Array.from(secret)).accounts({
                user: wallet.publicKey,
                vaultLp,
                vault,
                globalState: cfg.globalState,
                burnRequest: st.pda,
                userPendingReturns: pendingReturns(wallet.publicKey),
                collateralMint: cfg.collateralMint,
                vaultCollateralEscrow: vaultCollateralAta(vault),
                collateralEscrow: cfg.programCollateralVault,
                collateralTokenProgram: TOKEN_PROGRAM_ID,
                tokenProgram: TOKEN_2022_PROGRAM_ID,
                systemProgram: SystemProgram.programId,
            }), wallet, {
                secretBearing: true,
                secretDeadlineUnix: Number(req.deadline?.toString?.() ?? req.deadline ?? 0) + SLASH_CLAIM_EXPIRY_SECONDS,
            });
            log(`burn ${idHex.slice(0, 8)} slashed collateral claimed — withdraw it from pending returns`);
        } else if (kind === 'market') {
            const secret = burnSecretBytes(st);
            if (!secret || secret.length !== 32) throw new Error('missing burn secret in this browser — export/recover first');
            const flags = burnRecoveryFlags(req);
            const quote = flags.marketQuote;
            if (!flags.marketSettle || !quote) throw new Error('pool-price settlement is not available for this burn');
            if (!window.confirm(`Taking collateral at the pool price credits about ${fmtColl(quote.payout)} ${collSymbol()} to pending returns and reveals your burn key half so the LP can sweep any shared XMR output back. Continue?`)) return;
            await walletTx(program.methods.settleDeclinedAtMarket(Array.from(secret)).accounts({
                user: wallet.publicKey,
                vault: req.lpVault,
                globalState: cfg.globalState,
                burnRequest: st.pda,
                marketPool: cfg.marketPool,
                userPendingReturns: pendingReturns(wallet.publicKey),
                ...collateralAccounts(req.lpVault),
                collateralTokenProgram: TOKEN_PROGRAM_ID,
                systemProgram: SystemProgram.programId,
            }), wallet, {
                secretBearing: true,
                secretDeadlineUnix: Number(req.deadline?.toString?.() ?? req.deadline ?? 0) + BURN_CHOICE_WINDOW_SECONDS,
            });
            log(`burn ${idHex.slice(0, 8)} settled at the pool price — withdraw the collateral from pending returns`);
        } else if (kind === 'abandoned') {
            const secret = burnSecretBytes(st);
            if (!secret || secret.length !== 32) throw new Error('missing burn secret in this browser — export/recover first');
            if (!window.confirm('Reclaiming wsXMR reveals your burn key half on-chain so the LP can sweep the shared XMR output back. Continue?')) return;
            const userAta = await ensureAta(cfg.wsxmrMint, wallet.publicKey);
            await walletTx(program.methods.resolveDeclinedProposal(Array.from(secret)).accounts({
                caller: wallet.publicKey,
                vault,
                globalState: cfg.globalState,
                burnRequest: st.pda,
                wsxmrMint: cfg.wsxmrMint,
                userWsxmrAta: userAta,
                tokenProgram: TOKEN_2022_PROGRAM_ID,
                systemProgram: SystemProgram.programId,
            }), wallet, {
                secretBearing: true,
                secretDeadlineUnix: Number(req.deadline?.toString?.() ?? req.deadline ?? 0) + ABANDONED_CLAIM_WINDOW_SECONDS,
            });
            log(`burn ${idHex.slice(0, 8)} abandoned claim recovered — wsXMR re-minted to your wallet`);
        }
        const updated = await program.account.burnRequest.fetch(st.pda).catch(() => null);
        if (updated) st.req = updated;
        refreshAll().catch(() => {});
    } catch (e) {
        log(`burn recovery failed: ${e.message}`);
    }
}

async function trackBurn(idHex) {
    const st = burnState[idHex];
    // Stagger restored trackers: a browser with several historical requests
    // otherwise fires all account fetches in the same 3-second tick and trips
    // the public devnet RPC rate limit on page load. Burn recovery deadlines
    // can be 24h+ (plus the abandoned-claim window), so this tracker must not
    // retire after the shorter interactive mint-scale polling window.
    await sleep(400 + (parseInt(idHex.slice(0, 6), 16) % 2600));
    for (;;) {
        await sleep(8000);
        let req = null;
        try { req = await program.account.burnRequest.fetch(st.pda); } catch {}
        if (!req) continue;
        st.req = req;
        const status = statusName(req.status);
        if (['cancelled', 'slashed'].includes(status)) {
            updateSolBurnStorage(idHex, {
                abandoned: !!req.abandoned,
                auctionSlashClaim: burnAuctionClaimOf(req).toString(),
                recoveryChecked: true,
            });
        }
        const previousStatus = st.lastStatus;
        st.lastStatus = status;
        const burnNow = Math.floor(Date.now() / 1000);
        const recovery = burnRecoveryFlags(req, burnNow);
        const terminal = burnTerminal(req);

        if (terminal) {
            markSolRequestTerminal('burn', idHex, status);
            if (status === 'completed') {
                log(`burn ${idHex.slice(0, 8)} completed — claim XMR keys; reward is in pending returns`);
                showSolBurnCompletedUi(idHex).catch((e) => log('claim-keys unavailable: ' + e.message));
                if (!st.celebrated && previousStatus && previousStatus !== 'completed') {
                    st.celebrated = true;
                    markSolRequestCelebrated('burn', idHex);
                    showSolBurnComplete(fmtWsxmr(req.wsxmrAmount));
                }
            } else {
                setStep('sol-burn', 4, 'Resolved: ' + status);
                setSolBurnLoading(null);
                setStatus('resolved: ' + status);
                $('sol-burn-verify')?.classList.add('hidden');
                $('sol-burn-deadline')?.classList.add('hidden');
                $('sol-burn-abort-row')?.classList.add('hidden');
                $('sol-burn-recovery-row')?.classList.add('hidden');
            }
            retireSolanaSwap('burn', idHex, st, { completed: status === 'completed' });
            if (status === 'completed') await refreshAll();
            return;
        }

        const recoveryAvailable = recovery.forceSettle || recovery.resolveProposal || recovery.marketSettle || recovery.claimSlashed || recovery.reclaimAbandoned;
        setStatus(recoveryAvailable ? 'recovery available' : (status || '?'));
        syncSolanaSwap('burn', idHex, st, recoveryAvailable ? {
            state: 'recovery',
            message: burnRecoveryCopy(recovery) || 'Burn recovery action available.',
        } : {});
        // requested→0, proposed→1, committed→2, completed/terminal recovery→4 (LP finalize = 3)
        const stepIdx = status === 'completed' || status === 'cancelled' || status === 'slashed' ? 4
            : status === 'committed' ? 2
            : status === 'proposed' ? 1 : 0;
        const notes = {
            requested: recovery.forceSettle
                ? 'LP deadline expired — abort to restore wsXMR, or force-settle for collateral below.'
                : 'Waiting for the LP to send XMR…',
            proposed: recovery.resolveProposal
                ? recovery.marketSettle
                    ? 'Confirmation deadline expired — choose wsXMR back or collateral at the pool price below.'
                    : 'Confirmation deadline expired — resolve the proposal below to restore wsXMR.'
                : 'LP posted the XMR tx — verify receipt, then confirm below.',
            committed: recovery.claimSlashed
                ? 'LP finalize deadline expired — claim slashed collateral below.'
                : 'Receipt confirmed — waiting for the LP to finalize.',
            completed: 'Completed — claim XMR with the generated keys; reward is in pending returns.',
            cancelled: recovery.reclaimAbandoned
                ? 'LP abandoned the proposal — reclaim wsXMR below.'
                : 'Cancelled',
            slashed: recovery.claimSlashed
                ? 'Auction slash claim available — claim collateral below.'
                : 'Slashed',
        };
        setStep('sol-burn', stepIdx, notes[status] || status);
        if (status === 'requested' && !recovery.forceSettle) {
            setSolBurnLoading('Waiting for LP proposal…', 'The LP server generates its secret, posts the commitment on-chain, then sends XMR to the shared Monero address.');
        } else if (status === 'committed' && !recovery.claimSlashed) {
            setSolBurnLoading('Receipt confirmed — waiting for LP finalize…', 'The LP is finalizing the burn and revealing its secret on-chain.');
        } else {
            setSolBurnLoading(null);
        }
        $('sol-burn-verify')?.classList.toggle('hidden', status !== 'proposed');

        const burnDeadline = recovery.deadline;
        const burnRemain = burnDeadline ? burnDeadline - burnNow : 0;
        const burnDl = $('sol-burn-deadline');
        const showDeadline = burnDl && burnDeadline && !['completed', 'cancelled', 'slashed'].includes(status);
        if (showDeadline) {
            burnDl.classList.remove('hidden');
            const tr = $('sol-burn-time-remaining');
            if (tr) {
                if (burnRemain > 0) {
                    const h = Math.floor(burnRemain / 3600), m = Math.floor((burnRemain % 3600) / 60), sec = burnRemain % 60;
                    const label = status === 'requested'
                        ? 'LP response window closes'
                        : status === 'proposed' ? 'Confirmation window closes' : 'LP finalize window closes';
                    tr.textContent = `${label} in ${h}h ${m}m ${sec}s.`;
                } else if (status === 'committed' && !recovery.claimSlashed) {
                    const graceRemain = Math.max(0, burnDeadline + BURN_FINALIZE_GRACE_SECONDS - burnNow);
                    const gm = Math.floor(graceRemain / 60), gs = graceRemain % 60;
                    tr.textContent = `LP finalize deadline expired — slashed-collateral recovery opens in ${gm}m ${gs}s.`;
                } else {
                    tr.textContent = status === 'requested'
                        ? 'LP deadline expired — abort to restore wsXMR, or force-settle for collateral.'
                        : status === 'proposed'
                            ? recovery.marketSettle
                                ? `Confirmation deadline expired — choose within ${fmtWait(recovery.marketChoiceDeadline - burnNow)}: wsXMR back, or collateral at the pool price. Either reveals your key half.`
                                : 'Confirmation deadline expired — you can resolve the proposal and restore wsXMR. This reveals your key half so the LP can sweep the shared XMR back.'
                            : 'LP finalize deadline expired — slashing/recovery may be available.';
                }
            }
        } else if (burnDl) burnDl.classList.add('hidden');

        const burnAction = $('sol-abort-burn');
        const canAbort = recovery.forceSettle;
        const canResolve = recovery.resolveProposal;
        $('sol-burn-abort-row')?.classList.toggle('hidden', !(canAbort || canResolve));
        if (burnAction) burnAction.textContent = canResolve ? '↺ Get wsXMR back' : '↺ Abort burn request';

        const recoveryRow = $('sol-burn-recovery-row');
        const showRecoveryRow = recovery.forceSettle || recovery.marketSettle || recovery.claimSlashed || recovery.reclaimAbandoned;
        recoveryRow?.classList.toggle('hidden', !showRecoveryRow);
        $('sol-force-settle-burn')?.classList.toggle('hidden', !recovery.forceSettle);
        const marketButton = $('sol-market-settle-burn');
        if (marketButton) {
            marketButton.classList.toggle('hidden', !recovery.marketSettle);
            if (recovery.marketSettle && recovery.marketQuote) {
                marketButton.textContent = `Take ${fmtColl(recovery.marketQuote.payout)} ${collSymbol()} at the pool price`;
            }
        }
        $('sol-claim-slashed-burn')?.classList.toggle('hidden', !recovery.claimSlashed);
        $('sol-reclaim-abandoned-burn')?.classList.toggle('hidden', !recovery.reclaimAbandoned);
        const recoveryNote = $('sol-burn-recovery-note');
        if (recoveryNote) recoveryNote.textContent = burnRecoveryCopy(recovery);

        if (status === 'proposed' && !st.confirmed) {
            if (!st.sharedAddress && !isZero32(req.lpPublicSpendKey)) {
                try {
                    st.sharedAddress = await computeBurnAddress(
                        bytesHex(req.userPublicKey), bytesHex(req.userViewKey), bytesHex(req.lpPublicSpendKey)
                    );
                    updateSolBurnStorage(idHex, { sharedAddress: st.sharedAddress });
                } catch (e) {
                    console.warn('[sol-burn] shared address derivation failed:', e.message);
                }
            }
            const addrEl = $('sol-burn-shared-address');
            if (addrEl) addrEl.textContent = st.sharedAddress || 'derivation unavailable — check recovery data';
            // Once the verifier finds a transaction it owns the granular scan
            // status (mempool/confirmations/verified). Don't overwrite that on
            // every 5-second Solana poll — doing so made the panel flicker.
            if (!st.moneroTxHash) {
                setBurnScanStatus(`waiting for LP payment of ${fmtXmr(req.xmrAmount)} XMR…`);
            }
            startBurnVerifier(idHex);
        }
    }
}

$('sol-burn-confirm-manual')?.addEventListener('click', async () => {
    // M7 (Fourfold audit): with concurrent burns the singleton panel must never
    // confirm an arbitrary first-in-insertion-order burn — confirm_monero_lock
    // cannot verify payment, so a wrong-target confirmation is irreversible.
    // Selection is unambiguous only when exactly one proposed burn carries the
    // payment evidence currently displayed; otherwise refuse with directions.
    const candidates = Object.entries(burnState).filter(([, st]) => st.req && statusName(st.req.status) === 'proposed' && !st.confirmed);
    if (!candidates.length) return;
    let active;
    if (candidates.length === 1) {
        active = candidates[0];
    } else {
        const evidenced = candidates.filter(([, st]) => st.paymentVerified && st.moneroTxHash);
        if (evidenced.length === 1) {
            active = evidenced[0];
        } else {
            log(`multiple burns are active (${candidates.length}) and manual confirmation would be target-ambiguous — ` +
                `verify payment for exactly one burn first (or let the others resolve), then confirm. ` +
                `Active request ids: ${candidates.map(([h]) => h.slice(0, 8)).join(', ')}`);
            setBurnScanStatus('multiple active burns — manual confirmation blocked as ambiguous; see log', true);
            return;
        }
    }
    const [idHex, st] = active;
    if (st.timeLockedPayment) {
        log(`burn ${idHex.slice(0, 8)} has a time-locked payout flag — confirmation refused`);
        return;
    }
    const verified = !!st.paymentVerified;
    const confs = Number(st.paymentConfirmations || 0);
    const minConf = MONERO_CONFIG.confirmations || 20;
    const requiredConfsReached = verified && !st.paymentInPool && confs >= minConf;
    if (isMainnet()) {
        // The security boundary is the deliberate manual click: remote-node
        // scans never confirm automatically. Typing a phrase adds friction but
        // no meaningful verification guarantee, so mainnet uses the same direct
        // button-confirmation model with explicit surrounding warning copy.
        await confirmSolBurn(idHex, requiredConfsReached ? `manual button verified ${confs}-conf` : 'manual button-independent-verification');
        return;
    }
    const earlySafe = verified && !st.paymentInPool && confs >= 2;
    await confirmSolBurn(idHex, earlySafe ? `manual verified ${confs}-conf` : 'manual override');
});

$('sol-abort-burn')?.addEventListener('click', async () => {
    if (!wallet || !myVault) return;
    const now = Math.floor(Date.now() / 1000);
    const expired = (st) => {
        if (!st?.req) return false;
        const deadline = Number(st.req.deadline?.toString?.() ?? st.req.deadline ?? 0);
        return deadline && now >= deadline;
    };
    const active = Object.entries(burnState).find(([, st]) => expired(st) && ['requested', 'proposed'].includes(statusName(st.req.status)));
    if (!active) return;
    const [idHex, st] = active;
    const status = statusName(st.req.status);
    try {
        const userAta = await ensureAta(cfg.wsxmrMint, wallet.publicKey);
        const accounts = {
            caller: wallet.publicKey, vault: st.req.lpVault, globalState: cfg.globalState,
            burnRequest: st.pda, wsxmrMint: cfg.wsxmrMint, userWsxmrAta: userAta,
            tokenProgram: TOKEN_2022_PROGRAM_ID, systemProgram: SystemProgram.programId,
        };
        if (status === 'requested') {
            await walletTx(program.methods.abortBurn().accounts(accounts), wallet)
                .then(() => log(`burn ${idHex.slice(0, 8)} aborted`))
                .catch((e) => log('abort failed: ' + e.message));
        } else {
            await hydrateTrackedSecret('burn', idHex, st);
            const secret = burnSecretBytes(st);
            if (!secret || secret.length !== 32) throw new Error('missing burn secret in this browser — export/recover first');
            await walletTx(program.methods.resolveDeclinedProposal(Array.from(secret)).accounts(accounts), wallet, {
                secretBearing: true,
                secretDeadlineUnix: Number(st.req.deadline?.toString?.() ?? st.req.deadline ?? 0) + BURN_CHOICE_WINDOW_SECONDS,
            })
                .then(() => log(`burn ${idHex.slice(0, 8)} expired proposal resolved`))
                .catch((e) => log('proposal resolution failed: ' + e.message));
        }
    } catch (e) { log('burn recovery error: ' + e.message); }
});

const bindBurnRecoveryButton = (id, kind) => {
    $(id)?.addEventListener('click', () => {
        const active = selectedBurnRecovery(kind);
        if (!active) return log('that burn recovery action is not currently available');
        const [idHex, st] = active;
        runBurnRecovery(idHex, st, kind);
    });
};
bindBurnRecoveryButton('sol-force-settle-burn', 'force');
bindBurnRecoveryButton('sol-market-settle-burn', 'market');
bindBurnRecoveryButton('sol-claim-slashed-burn', 'slash');
bindBurnRecoveryButton('sol-reclaim-abandoned-burn', 'abandoned');

$('sol-reset-burn')?.addEventListener('click', () => {
    const hasActive = Object.values(burnState).some((st) => st.req && !['completed', 'cancelled', 'slashed'].includes(statusName(st.req.status)));
    if (hasActive && !window.confirm('This only hides the local panel. It does NOT cancel the on-chain burn or restore wsXMR. Export recovery data first if needed. Continue?')) return;
    hideStep('sol-burn');
    $('sol-burn-verify')?.classList.add('hidden');
    $('sol-burn-claim-panel')?.classList.add('hidden');
    setSolBurnLoading(null);
    $('sol-burn-abort-row')?.classList.add('hidden');
    $('sol-burn-recovery-row')?.classList.add('hidden');
    setStatus('—');
});

// ── Pending returns (shared by Co-LP panel + header button) ─────────────────
async function doWithdrawReturns() {
    if (!wallet) return;
    const pr = pendingReturns(wallet.publicKey);
    const acc = await conn.getAccountInfo(pr);
    if (!acc) return log('no pending returns account');
    const prAcc = await program.account.pendingReturns.fetch(pr);
    const hasCol = BigInt(prAcc.collateralAmount.toString()) > 0n;
    const hasSol = BigInt(prAcc.solAmount.toString()) > 0n;
    if (!hasCol && !hasSol) return log('nothing to withdraw');

    if (hasSol) {
        await walletTx(program.methods.withdrawSolReturns().accounts({
            owner: wallet.publicKey, pendingReturns: pr, globalState: cfg.globalState,
            solEscrow: cfg.solEscrow, systemProgram: SystemProgram.programId,
        }), wallet).then(() => log('withdrew SOL returns')).catch((e) => log('sol withdraw failed: ' + e.message));
    }
    if (hasCol) {
        const ownerCollateralAta = getAssociatedTokenAddressSync(cfg.collateralMint, wallet.publicKey, true, TOKEN_PROGRAM_ID);
        const pre = [wsol.ensureCollateralAtaInstruction(wallet.publicKey, wallet.publicKey, cfg.collateralMint)];
        const post = wsol.unwrapSolInstructions(wallet.publicKey, cfg.collateralMint);
        await walletTx(program.methods.withdrawCollateralReturns().accounts({
            owner: wallet.publicKey, pendingReturns: pr, globalState: cfg.globalState,
            collateralMint: cfg.collateralMint,
            collateralEscrow: cfg.programCollateralVault,
            ownerCollateralAta,
            collateralTokenProgram: TOKEN_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
        }).preInstructions(pre).postInstructions(post), wallet).then(() => log(`withdrew ${collSymbol()} returns`)).catch((e) => log('collateral withdraw failed: ' + e.message));
    }
    await refreshAll();
}
$('sol-withdraw')?.addEventListener('click', doWithdrawReturns);
$('sol-colp-withdraw')?.addEventListener('click', doWithdrawReturns);
$('withdraw-returns-btn')?.addEventListener('click', doWithdrawReturns);

// ── Co-LP ───────────────────────────────────────────────────────────────────
// Solana-native co-LP uses the protocol-owned full-range market. Discovery is
// intentionally account-scan based on devnet: request/position counts are small,
// and no indexer or trusted off-chain authorization is required.
let colpCache = { positions: [], requests: [] };
const marketKey = (k) => new PublicKey(cfg.market[k]);
const colpStatus = (x) => Object.keys(x || {})[0] || 'unknown';
const bnBig = (x) => BigInt(x?.toString?.() ?? x ?? 0);

function colpOracleSnapshot(pool) {
    const risk = endogenousRiskSnapshot(pool);
    const spot = spotPriceRaw(pool);
    const shortPrice = risk.prices?.[0] || 0n;
    const diff = spot > shortPrice ? spot - shortPrice : shortPrice - spot;
    const deviationBps = shortPrice ? Number(diff * 10_000n / shortPrice) : null;
    return { active: risk.active, spot, shortPrice, deviationBps };
}

function oracleGuardText(oracle) {
    if (oracle?.deviationBps == null) return 'insufficient short-window oracle history';
    const pct = (oracle.deviationBps / 100).toFixed(2);
    return oracle.deviationBps > 200
        ? `paused — spot/TWAP ${pct}% apart`
        : `ok — spot/TWAP ${pct}% apart`;
}

/** Anti-sandwich default floor: collateral value of the wsXMR leg at the
 * fully-elapsed short-window TWAP, with only a 1% user-slippage allowance.
 * The program independently rejects fulfillment outside a 2% spot/TWAP band;
 * the old 90%-of-spot default merely encoded the LP's manipulated price. */
function colpTwapFloor(pool, wsxmrAtomic) {
    const now = Math.floor(Date.now() / 1000);
    const accrued = accruePoolLocal(pool, now);
    const shortWindow = Number(bnBig(pool.twapWindows?.[0]));
    const [shortPrice] = sampleWindowTwap(accrued, shortWindow, accrued.lastUpdate);
    if (!shortPrice) return 0n;
    const exactAtTwap = (wsxmrAtomic * shortPrice + WSXMR_UNIT - 1n) / WSXMR_UNIT;
    return (exactAtTwap * 99n) / 100n || 1n;
}

async function marketQuoteCollateral(wsxmrAtomic) {
    const pool = await fetchRetry(() => program.account.marketPool.fetch(cfg.marketPool));
    const wr = bnBig(pool.wsxmrReserve);
    const cr = bnBig(pool.collateralReserve);
    if (!wr || !cr) return { pool, exact: 0n };
    return { pool, exact: (wsxmrAtomic * cr + wr - 1n) / wr };
}

async function updateColpQuote() {
    const q = $('sol-colp-quote');
    const inp = $('sol-colp-min-collateral');
    const amt = parseFloat($('sol-colp-amount')?.value);
    if (!q) return;
    if (!(amt > 0)) { q.textContent = 'enter wsXMR amount'; return; }
    try {
        const w = BigInt(Math.round(amt * 1e8));
        const { pool, exact } = await marketQuoteCollateral(w);
        q.textContent = exact ? `${fmtColl(exact)} collateral required now` : 'pool not active yet';
        const oracleEl = $('sol-colp-oracle');
        if (oracleEl) oracleEl.textContent = oracleGuardText(colpOracleSnapshot(pool));
        if (inp && !inp.value && exact) {
            const twapFloor = colpTwapFloor(pool, w);
            inp.placeholder = twapFloor
                ? `minimum collateral floor (default ${fmtColl(twapFloor)} = 99% TWAP)`
                : 'minimum collateral floor (waiting for short-window TWAP)';
        }
    } catch (e) {
        q.textContent = 'quote unavailable: ' + e.message.slice(0, 80);
    }
}

async function refreshColpPositions(force = false) {
    const el = $('sol-colp-positions');
    if (!el) return;
    if (!wallet) { el.innerHTML = '<div style="text-align:center;padding:20px;color:var(--muted);font-size:13px">Connect wallet to see positions</div>'; return; }
    el.innerHTML = '<div style="text-align:center;padding:20px;color:var(--muted);font-size:13px">Loading…</div>';
    try {
        const ownedLpVaults = vaultsCache
            .filter((v) => v.account.lpAddress.equals(wallet.publicKey))
            .map((v) => v.publicKey);
        const marketScan = await accounts.scanUserCoLpAccounts(conn, program, wallet.publicKey, ownedLpVaults, { force });
        const pool = await fetchRetry(() => program.account.marketPool.fetch(cfg.marketPool));
        const positions = marketScan.colpPositions;
        const requests = marketScan.colpRequests;
        const minePositions = positions.filter(({ account: p }) =>
            p.active && (p.user.equals(wallet.publicKey) ||
                vaultsCache.some((v) => v.publicKey.equals(p.vault) && v.account.lpAddress.equals(wallet.publicKey))));
        const mineRequests = requests.filter(({ account: r }) =>
            colpStatus(r.status) === 'requested' && (r.user.equals(wallet.publicKey) ||
                vaultsCache.some((v) => v.publicKey.equals(r.vault) && v.account.lpAddress.equals(wallet.publicKey))));
        colpCache = { positions: minePositions, requests: mineRequests };

        const poolWr = bnBig(pool.wsxmrReserve);
        const poolCr = bnBig(pool.collateralReserve);
        const oracle = colpOracleSnapshot(pool);
        const oracleBlocked = !oracle.shortPrice || (oracle.deviationBps ?? 201) > 200;
        const reqRows = mineRequests.map(({ publicKey, account: r }) => {
            const mine = r.user.equals(wallet.publicKey);
            const canFulfill = !mine && vaultsCache.some((v) => v.publicKey.equals(r.vault) && v.account.lpAddress.equals(wallet.publicKey));
            const exactNow = poolWr && poolCr
                ? (bnBig(r.wsxmrAmount) * poolCr + poolWr - 1n) / poolWr
                : 0n;
            const floorBlocked = exactNow > 0n && exactNow < bnBig(r.minCollateralAmount);
            const fillState = floorBlocked
                ? 'below your collateral floor — cancel and recreate at the corrected market quote'
                : oracleBlocked
                    ? `waiting for oracle convergence — ${oracleGuardText(oracle)}`
                    : 'fulfillable at the current pool quote';
            const fillColor = floorBlocked ? 'var(--warning,#f5a623)' : oracleBlocked ? 'var(--warning,#f5a623)' : 'var(--success,#2ecc71)';
            return `<div class="vault-card" style="border:1px solid var(--line-2);border-radius:10px;padding:12px;margin-bottom:10px">
              <div class="label-row"><span>request ${short(publicKey.toBase58(), 6)}</span><b>${mine ? 'your request' : 'fulfillable'}</b></div>
              <div class="meta" style="margin-top:8px">
                <div class="r"><span>wsXMR escrowed</span><b>${fmtWsxmr(r.wsxmrAmount)} wsXMR</b></div>
                <div class="r"><span>minimum collateral</span><b>${fmtColl(r.minCollateralAmount)}</b></div>
                <div class="r"><span>current exact collateral</span><b>${exactNow ? fmtColl(exactNow) : '—'}</b></div>
                <div class="r"><span>fulfillment state</span><b style="color:${fillColor}">${fillState}</b></div>
                <div class="r"><span>deadline</span><b>${new Date(Number(r.deadline) * 1000).toLocaleString()}</b></div>
              </div>
              <div style="display:flex;gap:8px;margin-top:10px">
                ${canFulfill ? `<button class="cta ghost" data-colp-action="fulfill" data-pda="${publicKey.toBase58()}">Fulfill</button>` : ''}
                <button class="cta ghost" data-colp-action="cancel" data-pda="${publicKey.toBase58()}">Cancel</button>
              </div>
            </div>`;
        });
        const posRows = minePositions.map(({ publicKey, account: p }) => {
            const mine = p.user.equals(wallet.publicKey);
            const liquidity = bnBig(p.liquidity);
            const totalShares = bnBig(pool.totalShares) || 1n;
            const collateralOut = bnBig(pool.collateralReserve) * liquidity / totalShares;
            const wsxmrOut = bnBig(pool.wsxmrReserve) * liquidity / totalShares;
            const q18 = 1_000_000_000_000_000_000n;
            const collIndexDelta = bnBig(pool.collateralFeeIndex) - bnBig(p.collateralFeeIndexCheckpoint);
            const wsIndexDelta = bnBig(pool.wsxmrFeeIndex) - bnBig(p.wsxmrFeeIndexCheckpoint);
            const collateralFees = ((liquidity * collIndexDelta) / q18 > collateralOut)
                ? collateralOut : (liquidity * collIndexDelta) / q18;
            const wsxmrFees = ((liquidity * wsIndexDelta) / q18 > wsxmrOut)
                ? wsxmrOut : (liquidity * wsIndexDelta) / q18;
            const userCollateralFee = collateralFees - collateralFees / 2n;
            const vaultCollateralLeg = collateralOut - collateralFees + collateralFees / 2n;
            const wsxmrPrincipal = wsxmrOut - wsxmrFees;
            const userWsxmrLeg = wsxmrPrincipal + (wsxmrFees - wsxmrFees / 2n);
            const lpWsxmrFee = wsxmrFees / 2n;
            const originalWsxmr = bnBig(p.wsxmrOriginal);
            const principalDelta = wsxmrPrincipal - originalWsxmr;
            const deltaPct = originalWsxmr ? Number((principalDelta * 10_000n) / originalWsxmr) / 100 : 0;
            const deltaLabel = principalDelta === 0n ? '0%' : `${deltaPct > 0 ? '+' : ''}${deltaPct}%`;
            return `<div class="vault-card" style="border:1px solid var(--line-2);border-radius:10px;padding:12px;margin-bottom:10px">
              <div class="label-row"><span>position ${short(publicKey.toBase58(), 6)}</span><b>${mine ? 'your wsXMR leg' : 'your vault leg'}</b></div>
              <div class="meta" style="margin-top:8px">
                <div class="r"><span>original wsXMR</span><b>${fmtWsxmr(p.wsxmrOriginal)} wsXMR</b></div>
                <div class="r"><span>current user wsXMR leg</span><b>${fmtWsxmr(userWsxmrLeg)} wsXMR</b></div>
                <div class="r"><span>wsXMR principal change</span><b>${fmtWsxmr(principalDelta < 0n ? -principalDelta : principalDelta)} wsXMR (${deltaLabel})</b></div>
                <div class="r"><span>vault collateral leg</span><b>${fmtColl(vaultCollateralLeg)}</b></div>
                <div class="r"><span>your collateral fee share</span><b>${fmtColl(userCollateralFee)}</b></div>
                <div class="r"><span>LP wsXMR fee share</span><b>${fmtWsxmr(lpWsxmrFee)} wsXMR</b></div>
                <div class="r"><span>pool shares</span><b>${p.liquidity.toString()}</b></div>
              </div>
              <div class="meta" style="margin-top:8px;color:var(--muted)">Unwind returns the current wsXMR asset leg to the user — not a guaranteed original principal amount — plus half of accrued fees in each token.</div>
              <button class="cta ghost" style="margin-top:10px" data-colp-action="unwind" data-pda="${publicKey.toBase58()}">Unwind</button>
            </div>`;
        });
        el.innerHTML = [...reqRows, ...posRows].join('') ||
            '<div style="text-align:center;padding:20px;color:var(--muted);font-size:13px">No open requests or active positions for this wallet. Other wallets’ positions are not shown here.</div>';
    } catch (e) {
        el.innerHTML = `<div style="text-align:center;padding:20px;color:var(--danger,#ff5470);font-size:13px">Co-LP scan failed: ${escapeHtml(e.message || String(e))}</div>`;
    }
}

async function openColpRequest() {
    if (!wallet || !myVault) return;
    const amt = parseFloat($('sol-colp-amount').value);
    if (!(amt > 0)) return;
    const wsxmrAmt = BigInt(Math.round(amt * 1e8));
    const status = $('sol-colp-status');
    status.style.display = 'block';
    status.textContent = 'Checking wsXMR balance…';
    try {
        const bal = await tokenBalStrict(ataOf(cfg.wsxmrMint, wallet.publicKey));
        if (wsxmrAmt > bal) {
            status.textContent = `insufficient wsXMR — balance ${fmtWsxmr(bal)}`;
            log(`insufficient wsXMR — balance ${fmtWsxmr(bal)}`);
            return;
        }
        status.textContent = 'Building on-chain Co-LP request…';
        const { pool, exact } = await marketQuoteCollateral(wsxmrAmt);
        if (!exact) throw new Error('market has no active two-sided liquidity yet');
        const twapFloor = colpTwapFloor(pool, wsxmrAmt);
        if (!twapFloor) throw new Error('short-window TWAP history is not available yet — retry after the market has matured');
        const floorInput = parseFloat($('sol-colp-min-collateral')?.value);
        const floor = floorInput > 0
            ? BigInt(Math.round(floorInput * collScale()))
            : twapFloor;
        if (floor > exact) throw new Error(`floor ${fmtColl(floor)} exceeds current exact requirement ${fmtColl(exact)}`);
        const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
        const nonce = await nextNonce();
        const rid = pdas.coLpRequestId(wallet.publicKey, myVault.pda, wsxmrAmt, floor, deadline, nonce);
        const reqPda = pdas.coLpRequestPda(rid, wallet.publicKey, program.programId);
        const userWsxmrAta = await ensureAta(cfg.wsxmrMint, wallet.publicKey);
        await walletTx(program.methods.requestCoLp(
            new BN(wsxmrAmt.toString()), new BN(floor.toString()), new BN(deadline.toString()), Array.from(rid)
        ).accounts({
            user: wallet.publicKey,
            vault: myVault.pda,
            globalState: cfg.globalState,
            marketPool: cfg.marketPool,
            coLpRequest: reqPda,
            wsxmrMint: cfg.wsxmrMint,
            userWsxmrAta,
            colpRequestEscrow: marketKey('coLpRequestEscrow'),
            marketCollateralVault: marketKey('collateralVault'),
            marketWsxmrVault: marketKey('wsxmrVault'),
            tokenProgram: TOKEN_2022_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
        }), wallet);
        log(`co-LP request submitted: ${short(reqPda.toBase58(), 8)} · exact current collateral ${fmtColl(exact)}`);
        status.textContent = 'Request submitted. Your wsXMR is escrowed until the LP fulfills or the request is cancelled.';
        await refreshAll();
        await refreshColpPositions(true);
    } catch (e) {
        status.textContent = 'request failed: ' + e.message;
        log('co-LP request failed: ' + e.message);
    }
}

async function fulfillColpRequest(entry) {
    const r = entry.account;
    if (!wallet) return;
    try {
        const { exact } = await marketQuoteCollateral(bnBig(r.wsxmrAmount));
        if (!exact) throw new Error('market is not active');
        const posPda = pdas.coLpPositionPda(r.vault, r.user, bnBig(r.positionNonce), program.programId);
        await walletTx(program.methods.fulfillCoLp(new BN(exact.toString())).accounts({
            lp: wallet.publicKey,
            vault: r.vault,
            globalState: cfg.globalState,
            marketPool: cfg.marketPool,
            coLpRequest: entry.publicKey,
            coLpPosition: posPda,
            collateralMint: cfg.collateralMint,
            wsxmrMint: cfg.wsxmrMint,
            vaultCollateralEscrow: pdas.vaultCollateralAtaPda(r.vault, program.programId),
            marketCollateralVault: marketKey('collateralVault'),
            marketWsxmrVault: marketKey('wsxmrVault'),
            colpRequestEscrow: marketKey('coLpRequestEscrow'),
            collateralTokenProgram: TOKEN_PROGRAM_ID,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
        }), wallet);
        log(`fulfilled co-LP request ${short(entry.publicKey.toBase58(), 8)} with ${fmtColl(exact)} collateral`);
        await refreshColpPositions(true);
    } catch (e) { log('co-LP fulfill failed: ' + e.message); }
}

async function cancelColpRequest(entry) {
    if (!wallet) return;
    try {
        const r = entry.account;
        const userWsxmrAta = await ensureAta(cfg.wsxmrMint, r.user);
        await walletTx(program.methods.cancelCoLpRequest().accounts({
            caller: wallet.publicKey,
            vault: r.vault,
            coLpRequest: entry.publicKey,
            globalState: cfg.globalState,
            marketPool: cfg.marketPool,
            wsxmrMint: cfg.wsxmrMint,
            userWsxmrAta,
            colpRequestEscrow: marketKey('coLpRequestEscrow'),
            tokenProgram: TOKEN_2022_PROGRAM_ID,
        }), wallet);
        log(`cancelled co-LP request ${short(entry.publicKey.toBase58(), 8)} — wsXMR refunded`);
        await refreshAll();
        await refreshColpPositions(true);
    } catch (e) { log('co-LP cancel failed: ' + e.message); }
}

async function unwindColpPosition(entry) {
    if (!wallet) return;
    try {
        const p = entry.account;
        const vaultAcc = await fetchRetry(() => program.account.vault.fetch(p.vault));
        const userCollateralAta = getAssociatedTokenAddressSync(cfg.collateralMint, p.user, true, TOKEN_PROGRAM_ID);
        const userWsxmrAta = await ensureAta(cfg.wsxmrMint, p.user);
        const lpWsxmrAta = await ensureAta(cfg.wsxmrMint, vaultAcc.lpAddress);
        const pre = [CU(400_000), wsol.ensureCollateralAtaInstruction(wallet.publicKey, p.user, cfg.collateralMint)];
        const post = p.user.equals(wallet.publicKey)
            ? wsol.unwrapSolInstructions(wallet.publicKey, cfg.collateralMint)
            : [];
        await walletTx(program.methods.unwindCoLp().preInstructions(pre).postInstructions(post).accounts({
            caller: wallet.publicKey,
            vault: p.vault,
            globalState: cfg.globalState,
            marketPool: cfg.marketPool,
            coLpPosition: entry.publicKey,
            collateralMint: cfg.collateralMint,
            wsxmrMint: cfg.wsxmrMint,
            vaultCollateralEscrow: pdas.vaultCollateralAtaPda(p.vault, program.programId),
            marketCollateralVault: marketKey('collateralVault'),
            marketWsxmrVault: marketKey('wsxmrVault'),
            userCollateralAta,
            userWsxmrAta,
            lpWsxmrAta: p.user.equals(vaultAcc.lpAddress) ? null : lpWsxmrAta,
            collateralTokenProgram: TOKEN_PROGRAM_ID,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
        }), wallet);
        log(`unwound co-LP position ${short(entry.publicKey.toBase58(), 8)}`);
        await refreshAll();
        await refreshColpPositions(true);
    } catch (e) { log('co-LP unwind failed: ' + e.message); }
}

$('sol-colp-open')?.addEventListener('click', openColpRequest);
$('sol-colp-positions')?.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('button[data-colp-action]');
    if (!btn) return;
    btn.disabled = true;
    const pda = btn.dataset.pda;
    const action = btn.dataset.colpAction;
    try {
        if (action === 'fulfill') {
            const entry = colpCache.requests.find((x) => x.publicKey.toBase58() === pda);
            if (entry) await fulfillColpRequest(entry);
        } else if (action === 'cancel') {
            const entry = colpCache.requests.find((x) => x.publicKey.toBase58() === pda);
            if (entry) await cancelColpRequest(entry);
        } else if (action === 'unwind') {
            const entry = colpCache.positions.find((x) => x.publicKey.toBase58() === pda);
            if (entry) await unwindColpPosition(entry);
        }
    } finally {
        btn.disabled = false;
    }
});
$('sol-colp-refresh')?.addEventListener('click', refreshColpPositions);
document.querySelectorAll('.colp-percentage-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
        const bal = parseFloat($('sol-colp-balance')?.textContent) || 0;
        const pct = Number(btn.dataset.solColpPct);
        const amt = $('sol-colp-amount');
        if (amt && bal > 0) amt.value = (bal * pct / 100).toFixed(8);
        updateColpQuote();
        updateActionButtons();
    });
});

// ── Vaults (LP) panel ───────────────────────────────────────────────────────
function renderLpPanel(vaults) {
    const grid = $('sol-lp-vaults');
    if (!grid) return;
    vaultsCache = vaults || [];
    if (!vaultsCache.length) {
        grid.innerHTML = '<div style="text-align:center;padding:40px;color:var(--muted)">No active LP vaults found</div>';
        $('sol-lp-manage')?.classList.add('hidden');
        return;
    }

    const collHuman = (raw) => Number(toBig(raw)) / collScale();
    const wsxmrHuman = (raw) => Number(toBig(raw)) / 1e8;
    const fmtAmount = (x) => x >= 1000 ? x.toLocaleString(undefined, { maximumFractionDigits: 0 })
        : x >= 100 ? x.toFixed(1)
        : x >= 1 ? x.toFixed(2)
        : x > 0 ? x.toFixed(4) : '0';

    grid.innerHTML = vaultsCache.map(({ publicKey: pda, account: v }) => {
        const pdaStr = pda.toBase58();
        const own = wallet && v.lpAddress?.equals?.(wallet.publicKey);
        const selected = pdaStr === selectedVaultStr;

        const collateralIdle = collHuman(v.collateralAmount);
        const lockedColl = collHuman(v.lockedCollateral);
        const coLpColl = collHuman(v.deployedCollateral);
        const totalColl = collateralIdle + coLpColl;
        const actualDebt = wsxmrHuman(toBig(v.normalizedDebt) * globalDebtIndex / DEBT_INDEX_PRECISION);
        const pendingDebt = wsxmrHuman(v.pendingDebt);
        const thresholdHuman = Number(toBig(v.thresholdLamportsPerWsxmr)) / collScale();

        // Match the EVM vault donut semantics: debt-reserved collateral,
        // pending-debt collateral, deployed co-LP, explicit request locks, and
        // the residual free slice. The LP threshold itself is the buffer line.
        const usedColl = actualDebt * thresholdHuman;
        const pendingColl = pendingDebt * thresholdHuman;
        const bufferColl = 0;
        const freeColl = Math.max(0, totalColl - usedColl - pendingColl - coLpColl - lockedColl);
        const pctOf = (x) => totalColl > 0 ? (x / totalColl) * 100 : 0;
        const pieChart = makePieChart(
            pctOf(usedColl), pctOf(pendingColl), pctOf(bufferColl),
            pctOf(coLpColl), pctOf(lockedColl), pctOf(freeColl)
        );

        const backing = backingInfo(v);
        const nominalBacking = collHuman(backing.nominalKickBacking);
        const riskBacking = collHuman(backing.kickBacking);
        const obligationColl = (actualDebt + pendingDebt) * thresholdHuman;
        const coverage = obligationColl > 0 ? (nominalBacking / obligationColl) * 100 : null;
        const riskCoverage = obligationColl > 0 ? (riskBacking / obligationColl) * 100 : null;
        const coverageDisplay = coverage == null ? '∞' : coverage > 9999 ? '>9,999%' : `${Math.round(coverage)}%`;
        const coverageColor = coverage == null ? 'var(--teal)' : coverage >= 150 ? 'var(--teal)' : coverage >= 120 ? 'var(--amber)' : 'var(--red)';
        const coverageRgb = coverage == null || coverage >= 150 ? '62,252,224' : coverage >= 120 ? '255,217,94' : '255,133,128';
        const riskLine = riskCoverage == null
            ? `${fmtAmount(riskBacking)} risk-adjusted backing`
            : `risk-adjusted coverage ${Math.round(riskCoverage)}%`;
        const oracleAdjusted = effectiveCoverageThreshold(v) > toBig(v.thresholdLamportsPerWsxmr);
        const status = v.frozen ? 'frozen' : v.kickActive ? 'kick active' : v.active ? 'active' : 'inactive';
        const statusColor = v.frozen || v.kickActive ? 'var(--red)' : v.active ? 'var(--teal)' : 'var(--amber)';
        const statusRgb = v.frozen || v.kickActive ? '255,133,128' : v.active ? '62,252,224' : '255,217,94';
        const debtLabel = pendingDebt > 0
            ? `${actualDebt.toFixed(4)} + ${pendingDebt.toFixed(4)} pending`
            : actualDebt.toFixed(4);

        return `<div class="vc sol-vault-card" data-vault-pda="${pdaStr}" style="${selected ? 'border-color:rgba(62,252,224,.65);box-shadow:0 0 0 1px rgba(62,252,224,.22),0 8px 42px rgba(62,252,224,.16);' : ''}">
          <div style="display:flex;align-items:center;justify-content:center;gap:8px;flex-wrap:wrap">
            <div class="vid">${short(pdaStr, 6)}</div>
            <span style="font-size:10px;text-transform:uppercase;letter-spacing:.08em;padding:4px 8px;border-radius:999px;border:1px solid rgba(${statusRgb},.35);color:${statusColor};background:rgba(255,255,255,.03)">${own ? 'your vault · ' : ''}${status}</span>
          </div>
          <div class="ring" style="display:flex;justify-content:center;margin:2px 0">${pieChart}</div>
          <div style="text-align:center;margin-bottom:2px">
            <div style="font-size:28px;font-weight:700;margin-bottom:4px;font-family:'JetBrains Mono';color:${coverageColor};text-shadow:0 0 20px rgba(${coverageRgb},.28)">${coverageDisplay}</div>
            <div style="font-size:10px;color:var(--muted);text-transform:uppercase;letter-spacing:.1em">${coverage == null ? 'no outstanding debt' : 'threshold coverage'}</div>
            <div style="font-size:12px;margin-top:4px;color:var(--muted)">${riskLine}</div>
            <div style="font-size:11px;margin-top:3px;color:${oracleAdjusted ? 'var(--amber)' : 'var(--faint)'}">${oracleAdjusted ? 'oracle-adjusted mint terms' : 'LP-declared mint terms'}</div>
          </div>
          <div class="vrow" style="border-top:1px solid var(--line-2);padding-top:12px">
            <span class="l"><span style="opacity:.6">collateral</span><b>${fmtAmount(totalColl)} collateral</b></span>
            <span class="l"><span style="opacity:.6">debt</span><b>${debtLabel} wsXMR</b></span>
            <span class="l"><span style="opacity:.6">LP</span><b>${short(v.lpAddress?.toBase58(), 6)}</b></span>
          </div>
          <div class="vrow" style="font-size:12px;gap:10px;margin-top:14px;display:grid;grid-template-columns:1fr 1fr;row-gap:10px">
            <span style="display:flex;align-items:center;gap:7px"><span style="color:#ff4444;font-size:14px;text-shadow:0 0 6px #ff444460">●</span> reserved <b style="margin-left:auto;color:var(--fg)">${fmtAmount(usedColl)}</b></span>
            <span style="display:flex;align-items:center;gap:7px"><span style="color:#8b5cf6;font-size:14px;text-shadow:0 0 6px #8b5cf660">●</span> pending <b style="margin-left:auto;color:var(--fg)">${fmtAmount(pendingColl)}</b></span>
            <span style="display:flex;align-items:center;gap:7px"><span style="color:#facc15;font-size:14px;text-shadow:0 0 6px #facc1560">●</span> safety <b style="margin-left:auto;color:var(--fg)">${fmtAmount(bufferColl)}</b></span>
            <span style="display:flex;align-items:center;gap:7px"><span style="color:#3b82f6;font-size:14px;text-shadow:0 0 8px #3b82f680">●</span> co-lp <b style="margin-left:auto;color:var(--fg)">${fmtAmount(coLpColl)}</b></span>
            <span style="display:flex;align-items:center;gap:7px"><span style="color:#f97316;font-size:14px;text-shadow:0 0 6px #f9731660">●</span> request lock <b style="margin-left:auto;color:var(--fg)">${fmtAmount(lockedColl)}</b></span>
            <span style="display:flex;align-items:center;gap:7px;grid-column:1/-1"><span style="color:#2fe6c4;font-size:14px;text-shadow:0 0 6px #2fe6c460">●</span> free <b style="margin-left:auto;color:var(--fg)">${fmtAmount(freeColl)}</b></span>
          </div>
          <div style="font-size:10px;color:var(--faint);margin-top:2px;text-align:center">${selected ? 'selected for mint/burn/co-LP' : 'click to select this vault'}</div>
        </div>`;
    }).join('');

    grid.querySelectorAll('[data-vault-pda]').forEach((card) => {
        card.addEventListener('click', async () => {
            const next = card.dataset.vaultPda;
            if (!next || next === selectedVaultStr) return;
            selectedVaultStr = next;
            await refreshVault().catch((e) => log('vault select failed: ' + e.message));
        });
    });

    // Owner management card — only when the connected wallet is the vault LP.
    const ownEntry = vaultsCache.find(({ account: v }) => wallet && v.lpAddress?.equals?.(wallet.publicKey));
    const manage = $('sol-lp-manage');
    if (!manage) return;
    if (!ownEntry) { manage.classList.add('hidden'); return; }
    manage.classList.remove('hidden');
    const v = ownEntry.account;
    const locked = BigInt(v.lockedCollateral?.toString?.() ?? v.lockedCollateral ?? 0);
    const free = BigInt(v.collateralAmount?.toString?.() ?? v.collateralAmount ?? 0) - locked;
    const os = $('sol-lp-own-stats');
    if (os) os.innerHTML = [
        ['Vault', short(ownEntry.publicKey.toBase58(), 8)],
        ['Collateral', `${fmtColl(v.collateralAmount)} collateral`],
        ['Free to withdraw', `${fmtColl(free > 0n ? free : 0n)} collateral`],
        ['Active', v.active ? 'yes' : 'no'],
        ['Frozen', v.frozen ? 'yes' : 'no'],
        ['Kick active', v.kickActive ? 'yes' : 'no'],
    ].map(([k, val]) => `<div class="r"><span>${k}</span><b>${val}</b></div>`).join('');
    // Prefill config inputs from current vault state.
    const setv = (id, val) => { const el = $(id); if (el && document.activeElement !== el) el.value = val; };
    setv('sol-cfg-threshold', v.thresholdLamportsPerWsxmr?.toString?.() ?? v.thresholdLamportsPerWsxmr);
    setv('sol-cfg-maxmint', fmtWsxmr(v.maxMintWsxmr).replace(/0+$/, '').replace(/\.$/, '') || '0');
    setv('sol-cfg-minburn', fmtWsxmr(v.minBurnAmount).replace(/0+$/, '').replace(/\.$/, '') || '0');
    setv('sol-cfg-minttimeout', v.mintTimeoutSeconds?.toString?.() ?? v.mintTimeoutSeconds);
    setv('sol-cfg-burntimeout', v.burnTimeoutSeconds?.toString?.() ?? v.burnTimeoutSeconds);
    setv('sol-cfg-griefing', v.mintGriefingDeposit?.toString?.() ?? v.mintGriefingDeposit);
    window.__solOwnVault = ownEntry;
}

$('sol-new-vault')?.addEventListener('click', async () => {
    if (!wallet) return log('connect wallet first');
    const pda = vaultPda(wallet.publicKey);
    if (await conn.getAccountInfo(pda)) return log('you already have a vault');
    try {
        const allowEntry = pdas.vaultAllowlistPda(wallet.publicKey, program.programId);
        const allowExists = !!(await conn.getAccountInfo(allowEntry));
        await walletTx(program.methods.createVault().accounts({
            lp: wallet.publicKey,
            vault: pda,
            globalState: cfg.globalState,
            vaultAllowlistEntry: allowExists ? allowEntry : null,
            collateralMint: cfg.collateralMint,
            vaultCollateralEscrow: pdas.vaultCollateralAtaPda(pda, program.programId),
            collateralTokenProgram: TOKEN_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
        }), wallet).then(() => log('vault created')).catch((e) => log('create vault failed: ' + e.message));
        await refreshVaults();
    } catch (e) { log('create vault error: ' + e.message); }
});

$('sol-lp-deposit-btn')?.addEventListener('click', async () => {
    const own = window.__solOwnVault;
    if (!own || !wallet) return;
    const amount = parseFloat($('sol-lp-deposit-amt')?.value);
    const raw = BigInt(Math.round(amount * collScale()));
    if (!(raw > 0n)) return log('enter an amount');
    try {
        const lpCollateralAta = getAssociatedTokenAddressSync(cfg.collateralMint, wallet.publicKey, true, TOKEN_PROGRAM_ID);
        const existingWsol = isWsolCollateral() ? await tokenBal(lpCollateralAta, TOKEN_PROGRAM_ID) : 0n;
        const pre = isWsolCollateral()
            ? wsol.wrapSolInstructions(wallet.publicKey, raw, cfg.collateralMint, existingWsol)
            : [wsol.ensureCollateralAtaInstruction(wallet.publicKey, wallet.publicKey, cfg.collateralMint)];
        // When a kick is live, pass the auction accounts so a covering deposit
        // actually executes the grace cure — including the kicker's unconditional
        // bond refund into their PendingReturns (M5).
        let auctionAcct = null, bondEscrowAcct = null, kickerPr = null, poolAcct = null;
        if (own.account?.kickActive) {
            const aucPda = auctionPda(own.publicKey);
            try {
                const auc = await program.account.auction.fetch(aucPda);
                if (auc.active) {
                    auctionAcct = aucPda;
                    bondEscrowAcct = auctionBondEscrow(own.publicKey);
                    kickerPr = pendingReturns(auc.kicker);
                    poolAcct = cfg.programCollateralVault;
                }
            } catch {}
        }
        await walletTx(program.methods.depositCollateral(new BN(raw.toString())).accounts({
            kickerPendingReturns: kickerPr,
            programCollateralPool: poolAcct,
            lp: wallet.publicKey,
            vault: own.publicKey,
            globalState: cfg.globalState,
            marketPool: cfg.marketPool,
            collateralMint: cfg.collateralMint,
            lpCollateralAta,
            vaultCollateralEscrow: pdas.vaultCollateralAtaPda(own.publicKey, program.programId),
            auction: auctionAcct,
            bondEscrow: bondEscrowAcct,
            collateralTokenProgram: TOKEN_PROGRAM_ID,
        }).preInstructions(pre), wallet).then(() => log(`deposited ${amount} ${collSymbol()}`)).catch((e) => log('deposit failed: ' + e.message));
        await refreshVaults();
        await refreshAll();
    } catch (e) { log('deposit error: ' + e.message); }
});

$('sol-lp-withdraw-btn')?.addEventListener('click', async () => {
    const own = window.__solOwnVault;
    if (!own || !wallet) return;
    const amount = parseFloat($('sol-lp-withdraw-amt')?.value);
    const raw = BigInt(Math.round(amount * collScale()));
    if (!(raw > 0n)) return log('enter an amount');
    try {
        const lpCollateralAta = getAssociatedTokenAddressSync(cfg.collateralMint, wallet.publicKey, true, TOKEN_PROGRAM_ID);
        const pre = [wsol.ensureCollateralAtaInstruction(wallet.publicKey, wallet.publicKey, cfg.collateralMint)];
        const post = wsol.unwrapSolInstructions(wallet.publicKey, cfg.collateralMint);
        await walletTx(program.methods.withdrawCollateral(new BN(raw.toString())).accounts({
            lp: wallet.publicKey,
            vault: own.publicKey,
            globalState: cfg.globalState,
            marketPool: cfg.marketPool,
            collateralMint: cfg.collateralMint,
            lpCollateralAta,
            vaultCollateralEscrow: pdas.vaultCollateralAtaPda(own.publicKey, program.programId),
            collateralTokenProgram: TOKEN_PROGRAM_ID,
        }).preInstructions(pre).postInstructions(post), wallet).then(() => log(`withdrew ${amount} ${collSymbol()}`)).catch((e) => log('withdraw failed: ' + e.message));
        await refreshVaults();
        await refreshAll();
    } catch (e) { log('withdraw error: ' + e.message); }
});

$('sol-lp-deposit-max')?.addEventListener('click', () => {
    const own = window.__solOwnVault;
    if (!own || !wallet) return;
    const ata = getAssociatedTokenAddressSync(cfg.collateralMint, wallet.publicKey, true, TOKEN_PROGRAM_ID);
    const dec = Math.min(collDecimals(), 6);
    if (isWsolCollateral()) {
        Promise.all([conn.getBalance(wallet.publicKey), tokenBal(ata, TOKEN_PROGRAM_ID)]).then(([sol, wsolRaw]) => {
            const gasBuf = 10_000_000n; // leave 0.01 SOL for tx fees
            const spendable = (BigInt(sol) > gasBuf ? BigInt(sol) - gasBuf : 0n) + wsolRaw;
            $('sol-lp-deposit-amt').value = (Number(spendable) / collScale()).toFixed(dec);
        });
    } else {
        tokenBal(ata, TOKEN_PROGRAM_ID).then((raw) => {
            $('sol-lp-deposit-amt').value = (Number(raw) / collScale()).toFixed(dec);
        });
    }
});
$('sol-lp-withdraw-max')?.addEventListener('click', () => {
    const own = window.__solOwnVault;
    if (!own) return;
    const v = own.account;
    const free = BigInt(v.collateralAmount?.toString?.() ?? 0) - BigInt(v.lockedCollateral?.toString?.() ?? 0);
    $('sol-lp-withdraw-amt').value = (Number(free > 0n ? free : 0n) / collScale()).toFixed(Math.min(collDecimals(), 6));
});

$('sol-cfg-save')?.addEventListener('click', async () => {
    const own = window.__solOwnVault;
    if (!own || !wallet) return log('connect the vault owner wallet');
    const num = (id) => { const el = $(id); return el ? el.value.trim() : ''; };
    const calls = [
        ['setThreshold', num('sol-cfg-threshold') && new BN(num('sol-cfg-threshold'))],
        ['setMaxMintWsxmr', num('sol-cfg-maxmint') && new BN(Math.round(parseFloat(num('sol-cfg-maxmint')) * 1e8))],
        ['setMinBurnAmount', num('sol-cfg-minburn') && new BN(Math.round(parseFloat(num('sol-cfg-minburn')) * 1e8))],
        ['setMintTimeout', num('sol-cfg-minttimeout') && new BN(Math.round(parseFloat(num('sol-cfg-minttimeout'))))],
        ['setBurnTimeout', num('sol-cfg-burntimeout') && new BN(Math.round(parseFloat(num('sol-cfg-burntimeout'))))],
        ['setMintGriefingDeposit', num('sol-cfg-griefing') && new BN(num('sol-cfg-griefing'))],
    ].filter(([, arg]) => arg !== false && arg !== '' && arg !== null && arg !== undefined);
    if (!calls.length) return log('nothing to save');
    for (const [method, arg] of calls) {
        try {
            await walletTx(program.methods[method](arg).accounts({
                lp: wallet.publicKey, vault: own.publicKey,
            }), wallet).then(() => log(`${method} saved`)).catch((e) => log(`${method} failed: ${e.message}`));
        } catch (e) { log(`${method} error: ${e.message}`); }
    }
    await refreshVaults();
});

// ── Resume tracking ─────────────────────────────────────────────────────────
async function resumeTracked() {
    for (const k of Object.keys(localStorage)) {
        let data;
        try { data = JSON.parse(localStorage.getItem(k)); } catch { continue; }
        if (!data || typeof data !== 'object') continue;
        const storageKind = k.startsWith('sol-mint-') ? 'mint' : k.startsWith('sol-burn-') ? 'burn' : null;
        if (!storageKind) continue;
        const storageId = k.slice(9);
        try {
            // Legacy plaintext rows migrate silently when the active mode can
            // do so without user interaction. Password-mode rows wait for lazy
            // migration so page load never invokes a password prompt.
            if (typeof data.secret === 'string') {
                const snapshot = getSecretStoreSnapshot();
                if (snapshot.mode === 'device' || snapshot.passwordUnlocked) {
                    try { await normalizeTrackedSecretStorage(storageKind, storageId, data); }
                    catch (e) { console.warn('[solana] legacy secret migration deferred:', e); }
                }
            }
            if (storageKind === 'mint') {
                const { celebrated, terminalStatus } = data;
                const mintRecoveryPossible = ['keyCancelled', 'expiredReady'].includes(terminalStatus) && !data.mintRecoveryHidden;
                if ((terminalStatus && !mintRecoveryPossible) || celebrated) continue;
                const id = storageId;
                if (!mintState[id]) {
                    mintState[id] = await readTrackedState('mint', id);
                    trackMint(id);
                }
            } else if (k.startsWith('sol-burn-')) {
                const { terminalStatus } = data;
                // Cancelled/slashed burns can still carry a user recovery claim
                // (abandoned-proposal wsXMR or auction slash collateral). Resume
                // them once so the tracker can inspect those on-chain fields;
                // truly terminal rows retire immediately.
                const recoveryUnknown = ['cancelled', 'slashed'].includes(terminalStatus) && !data.recoveryChecked;
                const recoveryOutstanding = ['cancelled', 'slashed'].includes(terminalStatus)
                    && (!!data.abandoned || BigInt(data.auctionSlashClaim || 0) > 0n);
                if (terminalStatus && !(recoveryUnknown || recoveryOutstanding)) continue;
                const id = storageId;
                if (!burnState[id]) {
                    burnState[id] = await readTrackedState('burn', id);
                    trackBurn(id);
                }
            }
        } catch (e) {
            console.warn('[solana] stored request restore stopped:', e);
            log('could not restore browser-local mint/burn tracking; use the recovery-security panel if a password-protected secret needs unlocking');
            return;
        }
    }
}

// ── Stats strip + prices ────────────────────────────────────────────────────
async function refreshStats() {
    // Only vault discovery remains — the stats strip DOM was removed, but the
    // vault pickers and LP panel read vaultsCache.
    try {
        const vaults = await discoverVaults();
        if (vaults.length) vaultsCache = vaults;
    } catch {}
}

async function refreshXmrPrice() {
    const el = $('xmrPx');
    if (!el) return;
    const cgXmr = async (url) => (await (await fetch(url, { signal: AbortSignal.timeout(5000) })).json())?.monero?.usd || 0;
    const yahooXmr = async (url) => (await (await fetch(url, { signal: AbortSignal.timeout(5000) })).json())?.chart?.result?.[0]?.meta?.regularMarketPrice || 0;
    const localPriceProxy = ['localhost', '127.0.0.1', ''].includes(location.hostname);
    for (const fn of [
        ...(localPriceProxy ? [
            () => cgXmr('/api/price?ids=monero&vs_currencies=usd'),
            () => yahooXmr('/api/yahoo?symbol=XMR-USD'),
        ] : []),
        () => cgXmr('https://api.coingecko.com/api/v3/simple/price?ids=monero&vs_currencies=usd'),
    ]) {
        try { const usd = await fn(); if (usd) { xmrUsd = usd; el.textContent = '$' + Number(usd).toLocaleString(); updateMintEstimate(); updateBurnEstimate(); return; } } catch {}
    }
    try {
        const c = await (await fetch('https://api.coincap.io/v2/assets/monero', { signal: AbortSignal.timeout(5000) })).json();
        const usd = parseFloat(c?.data?.priceUsd);
        if (usd) { xmrUsd = usd; el.textContent = '$' + usd.toLocaleString(); updateMintEstimate(); updateBurnEstimate(); }
    } catch {}
}

// ── Boot ────────────────────────────────────────────────────────────────────
export async function initSolanaWorkspace() {
    document.body.classList.add('js-loaded'); // same anti-flash gate as EVM init
    buildWorkspace();

    // No DEX pool exists for the Solana deployment — hide the Trade pill.
    $('dexscreener-link')?.classList.add('hidden');

    // Wallet chrome buttons (shared header) + in-panel prompt button.
    // Synchronous label change proves the click reached our handler even
    // if the wallet popup never appears.
    const wireConnect = (btn) => {
        btn?.addEventListener('click', () => {
            const label = btn.textContent;
            btn.textContent = 'Connecting…';
            btn.disabled = true;
            connectPhantom().finally(() => {
                if (!wallet) { btn.textContent = label; btn.disabled = false; }
            });
        });
    };
    wireConnect($('connect-wallet'));
    wireConnect($('sol-connect-phantom'));
    $('disconnect-wallet')?.addEventListener('click', disconnectPhantom);

    wireTabs();
    wireWorkspace();
    mountSecretStoreControls('sol-recovery-security');
    ensureSharedUi();
    renderSolanaRiskBanner();
    renderSolanaResumeBanner();

    setWalletChrome();
    loadManifestVaults().then(() => refreshVaults()).catch((e) => log('vault load failed: ' + e.message));
    refreshStats();
    refreshXmrPrice();
    setInterval(refreshStats, 60000);
    setInterval(refreshXmrPrice, 5 * 60 * 1000);

    // Auto-connect if Phantom already trusts this origin
    const prov = getSolanaProvider();
    if (prov) {
        try {
            const resp = await prov.connect({ onlyIfTrusted: true });
            wallet = prov;
            attachWallet(wallet);
            setWalletChrome();
            checkCluster();
            refreshAll().catch(() => {});
            resumeTracked().catch((e) => console.warn('resume tracking failed:', e));
            log(`auto-connected ${wallet.publicKey.toBase58()} via ${isPhantom(prov) ? "Phantom" : "solana wallet"}`);
        } catch { /* user gesture required */ }
    }
    log(`solana workspace ready — program ${short(cfg.programId.toBase58(), 8)} · cluster ${cfg.raw.cluster}`);
}

function wireWorkspace() {
    $('sol-mint-amount')?.addEventListener('input', () => { updateMintEstimate(); updateActionButtons(); });
    $('sol-burn-amount')?.addEventListener('input', () => { updateBurnEstimate(); updateActionButtons(); });
    $('sol-colp-amount')?.addEventListener('input', () => { updateColpQuote(); updateActionButtons(); });
    $('sol-colp-min-collateral')?.addEventListener('input', updateActionButtons);
    $('sol-start-mint')?.addEventListener('click', doMint);
    $('sol-start-burn')?.addEventListener('click', doBurn);
    $('sol-mint-lp-detail-toggle')?.addEventListener('click', () => {
        $('sol-mint-lp-detail')?.classList.toggle('hidden');
    });
    // burn percentage chips
    document.querySelectorAll('.percentage-btn[data-sol-pct]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const bal = parseFloat($('sol-burn-balance')?.textContent?.match(/[\d.]+/)?.[0]) || 0;
            // balance text is "Balance: X wsXMR" — read the live ATA instead
            tokenBal(ataOf(cfg.wsxmrMint, wallet?.publicKey || PublicKey.default)).then((raw) => {
                const b = Number(raw) / 1e8;
                const pct = Number(btn.dataset.solPct);
                const inp = $('sol-burn-amount');
                if (inp) inp.value = (b * pct / 100).toFixed(8);
                updateBurnEstimate();
                updateActionButtons();
                const fb = $('sol-burn-pct-feedback');
                if (fb) fb.textContent = `${pct === 100 ? 'MAX' : pct + '%'} of ${b.toFixed(8)}`;
            });
        });
    });
    // vault picker dropdown toggles — CSS shows .vp-list under .vault-picker.open
    for (const p of PICKER_PREFIXES) {
        $(`${p}-vp-selected`)?.addEventListener('click', (e) => {
            e.stopPropagation();
            $(`${p}-vault-picker`)?.classList.toggle('open');
        });
        $(`${p}-vault-select`)?.addEventListener('change', (e) => {
            if (!e.target.value) return;
            selectedVaultStr = e.target.value;
            refreshVault().catch((err) => log('vault select failed: ' + err.message));
            renderLpPanel(vaultsCache);
        });
    }
    document.addEventListener('click', (e) => {
        if (!e.target.closest('.vault-picker')) {
            document.querySelectorAll('#solana-panel .vault-picker.open').forEach((el) => el.classList.remove('open'));
        }
    });
    renderSolFunding('mint');
    renderSolFunding('burn');
    updateActionButtons();
}
