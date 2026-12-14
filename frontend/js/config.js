// Wrapsynth multi-chain configuration.
//
// Each chain runs an INDEPENDENT wsXMR deployment — separate hub, token,
// collateral asset, LP vaults, and pool. There is no bridging between them.
// The user picks a chain explicitly; there is no default chain.
//
// Per-chain contract addresses come from deployment.<key>.json manifests
// (written by the forge deploy scripts, copied into frontend/). Manifests
// are fetched lazily on chain selection and cached.

export const CHAINS = {
    bnb: {
        key: 'bnb',
        // Legacy EVM reference deployment — parked. Hidden from the default picker
        // (Solana is the live track); deep-link with ?experimental=1 for legacy access.
        experimental: true,
        chainId: 56,
        name: 'BNB Chain',
        chainIcon: 'assets/chains/bnb.png',
        // Verified against browser-context getLogs (2026-10). Removed:
        // ankr (getLogs requires API key), onfinality/blastapi (429),
        // meowrpc (no getLogs), llamarpc (dead DNS), publicnode (Cloudflare
        // 403s on browser origins despite passing curl).
        rpcUrls: [
            'https://bsc-dataseed.binance.org',
            'https://bsc-dataseed.bnbchain.org',
            'https://rpc-bsc.48.club',
            'https://bsc.drpc.org'
        ],
        explorer: 'https://bscscan.com',
        explorerName: 'BscScan',
        nativeCurrency: { name: 'BNB', symbol: 'BNB', decimals: 18 },
        manifestUrl: './deployment.bnb.json',
        dexscreenerSlug: 'bsc',
        collateral: {
            symbol: 'QQQB',
            decimals: 18,
            collateralScale: '1',
            name: 'Invesco QQQ (bStocks)',
            icon: 'assets/tokens/qqqb.png',
            priceProxy: { yahoo: 'QQQ' },
            address: '0x205812CdBed920aFf76C6580abD681a46D11efc7',
            whatItIs: 'Tokenized Invesco QQQ — tracks the Nasdaq-100 ETF (bStocks)',
            note: 'Securities-linked token; availability varies by jurisdiction.',
        },
        // Where users can get each asset this chain requires.
        // {wsxmr} in a url is replaced with the deployed wsXMR address.
        acquire: {
            gas: [
                { label: 'Buy BNB (Binance)', url: 'https://www.binance.com/en/buy/bnb' },
                { label: 'Swap on PancakeSwap', url: 'https://pancakeswap.finance/swap?chain=bsc&outputCurrency=BNB' },
            ],
            collateral: [
                { label: 'Buy QQQB on PancakeSwap', url: 'https://pancakeswap.finance/swap?chain=bsc&outputCurrency=0x205812CdBed920aFf76C6580abD681a46D11efc7' },
            ],
            wsxmr: [
                { label: 'Buy wsXMR on PancakeSwap', url: 'https://pancakeswap.finance/swap?chain=bsc&outputCurrency={wsxmr}' },
            ],
            // Rough guide: mint needs griefing deposit (vault-set, ~0.001 BNB
            // suggested) plus gas. Displayed in the funding panel.
            gasHint: 'Minting needs BNB for gas plus the vault\'s griefing deposit (~0.001 BNB typical).',
        },
        blockTimeSec: 0.45,  // BSC measured ~0.45s/block post-Fermi (was 0.75)
        logChunkSize: 5000   // BSC public RPCs allow ~5k-block getLogs
    },
    base: {
        key: 'base',
        // Legacy EVM reference deployment — parked. Hidden from the default picker
        // (Solana is the live track); deep-link with ?experimental=1 for legacy access.
        experimental: true,
        chainId: 8453,
        name: 'Base',
        chainIcon: 'assets/chains/base.png',
        rpcUrls: [
            'https://mainnet.base.org',
            'https://base.drpc.org',
            'https://base-rpc.publicnode.com'
        ],
        explorer: 'https://basescan.org',
        explorerName: 'BaseScan',
        nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
        manifestUrl: './deployment.base.json',
        dexscreenerSlug: 'base',
        collateral: {
            symbol: 'USDC',
            decimals: 6,
            collateralScale: '1000000000000',
            name: 'USD Coin',
            icon: 'assets/tokens/usdc.png',
            priceProxy: { fixedUsd: 1 },
            address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
            whatItIs: 'Native USDC on Base — Circle-issued USD stablecoin',
            note: 'USDC is issuer-controlled and can be frozen/blacklisted; beta vaults should size this risk explicitly.',
        },
        acquire: {
            gas: [
                { label: 'Buy ETH (Coinbase)', url: 'https://www.coinbase.com/how-to-buy/ethereum' },
                { label: 'Bridge to Base', url: 'https://bridge.base.org' },
            ],
            collateral: [
                { label: 'Buy USDC on Uniswap', url: 'https://app.uniswap.org/swap?chain=base&outputCurrency=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
                { label: 'Get USDC on Coinbase', url: 'https://www.coinbase.com/usdc' },
            ],
            wsxmr: [
                { label: 'Buy wsXMR on Uniswap', url: 'https://app.uniswap.org/swap?chain=base&outputCurrency={wsxmr}' },
            ],
            gasHint: 'Minting needs ETH on Base for gas plus the vault\'s griefing deposit (~0.0002 ETH typical).',
        },
        blockTimeSec: 2,     // Base 2s blocks
        logChunkSize: 9000   // Base public RPCs allow ~10k-block getLogs
    },
    ethereum: {
        key: 'ethereum',
        // Legacy EVM reference deployment — parked. Hidden from the default picker
        // (Solana is the live track); deep-link with ?experimental=1 for legacy access.
        experimental: true,
        chainId: 1,
        name: 'Ethereum',
        chainIcon: null,
        rpcUrls: [
            'https://ethereum-rpc.publicnode.com',
            'https://eth.drpc.org'
        ],
        explorer: 'https://etherscan.io',
        explorerName: 'Etherscan',
        nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
        manifestUrl: './deployment.ethereum.json',
        dexscreenerSlug: 'ethereum',
        collateral: {
            symbol: 'DAI',
            decimals: 18,
            collateralScale: '1',
            name: 'Dai Stablecoin',
            icon: null,
            priceProxy: { coingecko: 'dai' },
            address: '0x6B175474E89094C44Da98b954EedeAC495271d0F',
            whatItIs: 'MakerDAO DAI — collateral-backed USD stablecoin held raw by vaults',
            note: 'DAI is issuer/governance-dependent; it is not a bearer asset like XMR.',
        },
        acquire: {
            gas: [
                { label: 'Buy ETH (Coinbase)', url: 'https://www.coinbase.com/how-to-buy/ethereum' },
                { label: 'Swap USDC for ETH on Uniswap', url: 'https://app.uniswap.org/swap?chain=mainnet&inputCurrency=0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48&outputCurrency=ETH' },
            ],
            collateral: [
                { label: 'Buy DAI on Uniswap', url: 'https://app.uniswap.org/swap?chain=mainnet&outputCurrency=0x6B175474E89094C44Da98b954EedeAC495271d0F' },
            ],
            wsxmr: [
                { label: 'Buy wsXMR on Uniswap', url: 'https://app.uniswap.org/swap?chain=mainnet&outputCurrency={wsxmr}' },
            ],
            gasHint: 'Minting needs ETH for mainnet gas plus the vault\'s griefing deposit. Mainnet gas can be expensive.',
        },
        blockTimeSec: 12,    // Ethereum mainnet ~12s slots
        logChunkSize: 2000   // conservative getLogs range for public Ethereum RPCs
    },
    solana: {
        key: 'solana',
        // Non-EVM chain: chainId is a sentinel string, evm:false tells the
        // app to route wallet/flow logic through js/solana/ instead of viem.
        chainId: 'solana',
        evm: false,
        name: 'Solana Devnet',
        chainIcon: 'assets/chains/solana.png',
        rpcUrls: [],        // Solana uses web3.js Connection, not viem transports
        explorer: 'https://solscan.io',
        explorerName: 'Solscan',
        nativeCurrency: { name: 'Solana', symbol: 'SOL', decimals: 9 },
        manifestUrl: './deployment.solana.json',
        collateral: {
            symbol: 'SOL',
            decimals: 9,
            collateralScale: '1',
            name: 'Solana (native WSOL)',
            icon: null,
            priceProxy: { yahoo: 'SOL-USD', coingecko: 'solana' },
            address: 'So11111111111111111111111111111111111111112',
            whatItIs: 'Native SOL (automatically wrapped/unwrapped via canonical SPL WSOL with no freeze authority)',
            note: 'Devnet deployment — devnet SOL and wsXMR have no real-world value, while Monero swap addresses may still be mainnet XMR addresses. Use only small test amounts.',
        },
        acquire: {
            gas: [
                { label: 'Get devnet SOL ( faucet )', url: 'https://faucet.solana.com' },
            ],
            collateral: [],
            wsxmr: [],
            gasHint: 'Devnet: get free SOL from the faucet. SOL is used for both gas and collateral (wrapped/unwrapped automatically).',
        },
        // Solana-specific runtime config — consumed by js/solana/solanaApp.js
        solana: {
            cluster: 'devnet',
        },
        blockTimeSec: 0.4,
        logChunkSize: 0
    }
};


/**
 * Experimental chains are hidden from normal chain discovery. They are enabled
 * only by an explicit ?chain=<experimental> deep link or ?experimental=1, which
 * is then remembered in this browser. This prevents a production beta deployment
 * from accidentally exposing unfinished integrations just because their manifest
 * files are present.
 */
export function experimentalChainsEnabled() {
    try {
        const params = new URLSearchParams(window.location.search);
        if (params.get('experimental') === '1') {
            localStorage.setItem('wrapsynth-show-experimental', '1');
        }
        const deepLinked = params.get('chain');
        if (deepLinked && CHAINS[deepLinked]?.experimental) return true;
        return localStorage.getItem('wrapsynth-show-experimental') === '1';
    } catch {
        return false;
    }
}

// ─── Active chain state ─────────────────────────────────────────────────────

const _manifests = {};          // chainKey -> parsed deployment manifest
let _activeChainKey = null;     // set by setActiveChain() — no default

export function getChainConfig(key) { return CHAINS[key] || null; }
export function getActiveChainKey() { return _activeChainKey; }
export function getActiveChain() { return CHAINS[_activeChainKey] || null; }
export function getDeployment(key) { return _manifests[key] || null; }
export function chainKeyForId(chainId) {
    const id = Number(chainId);
    return Object.keys(CHAINS).find(k => CHAINS[k].chainId === id) || null;
}

/**
 * Fetch (once) and cache a chain's deployment manifest.
 * Returns null when the manifest doesn't exist yet (chain not deployed).
 */
function _isNonzeroAddress(value) {
    return typeof value === 'string'
        && /^0x[0-9a-fA-F]{40}$/.test(value)
        && value.toLowerCase() !== '0x0000000000000000000000000000000000000000';
}

/**
 * Fail closed on stale pre-hardening manifests. The current ABI requires the
 * split BurnSettlement facet and a manifest-recorded collateral token; older
 * Base/BNB manifests point at deployments that predate the burn-solvency and
 * key-binding fixes and must not be served to users.
 */
function _isBase58Key(value) {
    return typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);
}

export function validateDeploymentManifest(key, manifest) {
    const cfg = CHAINS[key];
    if (!manifest || typeof manifest !== 'object') return 'manifest is not an object';
    if (manifest.network !== key) return `manifest network ${manifest.network} does not match ${key}`;
    if (cfg.evm === false) {
        // Solana-native manifest: base58 program/mint/pool keys instead of
        // EVM facet addresses. The validator must fail closed on a manifest
        // that does not match the configured devnet collateral mint.
        for (const field of ['programId', 'globalState', 'wsxmrMint', 'collateralMint', 'programCollateralVault']) {
            if (!_isBase58Key(manifest[field])) return `missing/invalid ${field}`;
        }
        for (const field of ['pool', 'collateralVault', 'wsxmrVault', 'coLpRequestEscrow']) {
            if (!_isBase58Key(manifest.market?.[field])) return `missing/invalid market.${field}`;
        }
        // Cluster-aware validation + display metadata: the same frontend serves
        // devnet and mainnet-beta deployments, and the manifest is the source of
        // truth for which one this build targets. Mainnet collateral is canonical
        // Wrapped SOL (NATIVE_MINT — censorship-resistant, no freeze authority).
        const NATIVE_WSOL = 'So11111111111111111111111111111111111111112';
        const LEGACY_DEVNET_DUSDC = 'AzbtcKwopNvTiSEzLtQ4HaHCoq8dW8oBQTb1vWsTxVNm';
        const isMainnetManifest = (manifest.cluster || '').startsWith('mainnet');
        const allowedDevnet = new Set([NATIVE_WSOL, LEGACY_DEVNET_DUSDC]);
        if (isMainnetManifest && manifest.collateralMint !== NATIVE_WSOL) {
            return `manifest collateralMint ${manifest.collateralMint} does not match expected WSOL ${NATIVE_WSOL}`;
        }
        if (!isMainnetManifest && !allowedDevnet.has(manifest.collateralMint)) {
            return `manifest collateralMint ${manifest.collateralMint} does not match expected devnet collateral`;
        }
        const isWsol = manifest.collateralMint === NATIVE_WSOL;
        cfg.collateral.address = manifest.collateralMint;
        cfg.collateral.decimals = Number(manifest.collateralDecimals ?? (isWsol ? 9 : 6));
        if (!isWsol) {
            cfg.collateral.symbol = 'dUSDC';
            cfg.collateral.name = 'Devnet USDC substitute';
            cfg.collateral.priceProxy = { fixedUsd: 1 };
        }
        if (isMainnetManifest) {
            cfg.name = 'Solana Mainnet Beta';
            cfg.collateral.address = NATIVE_WSOL;
            cfg.collateral.symbol = 'SOL';
            cfg.collateral.decimals = 9;
            cfg.collateral.name = 'Solana (native WSOL)';
            cfg.collateral.priceProxy = { yahoo: 'SOL-USD', coingecko: 'solana' };
            cfg.collateral.whatItIs = 'Native SOL on Solana mainnet (auto-wrapped via canonical WSOL — no freeze authority)';
            cfg.collateral.note = 'Mainnet beta — real SOL collateral and real XMR. Supply is hard-capped and oracle security is bootstrapping. Use small amounts only.';
            cfg.acquire.gas = [];
            cfg.acquire.gasHint = 'Minting needs SOL for gas plus the vault\'s SOL griefing deposit. Vault collateral is native SOL (wrapped/unwrapped automatically).';
            if (cfg.solana) cfg.solana.cluster = 'mainnet-beta';
        }
        return null;
    }
    if (Number(manifest.chainId) !== cfg.chainId) return `manifest chainId ${manifest.chainId} does not match ${cfg.chainId}`;
    if (manifest.riskModel !== 'endogenous-multi-window-twap-gated-cdp') return 'manifest is not from the endogenous-CDP hardened deployment';
    for (const field of ['wsXMR', 'wsXmrHub', 'liquidityRouter', 'pool']) {
        if (!_isNonzeroAddress(manifest[field])) return `missing/invalid ${field}`;
    }
    for (const facet of ['VaultFacet', 'MintFacet', 'BurnFacet', 'BurnSettlementFacet', 'LiquidationAuctionFacet', 'CoLPFacet']) {
        if (!_isNonzeroAddress(manifest.facets?.[facet])) return `missing/invalid facets.${facet}`;
    }
    if (!_isNonzeroAddress(manifest.collateralAddress)) return 'missing/invalid collateralAddress';
    if (manifest.collateralAddress.toLowerCase() !== cfg.collateral.address.toLowerCase()) {
        return `manifest collateral ${manifest.collateralAddress} does not match ${cfg.collateral.symbol} ${cfg.collateral.address}`;
    }
    return null;
}

const _manifestPromises = {};
const _manifestMisses = {};
const MANIFEST_MISS_RETRY_MS = 60_000;

export async function loadDeployment(key) {
    if (!CHAINS[key]) throw new Error(`Unknown chain: ${key}`);
    if (_manifests[key]) return _manifests[key];
    // bootChain() and initChainPicker() both enumerate the registry at page
    // startup. Share in-flight probes and remember misses briefly so one
    // absent optional chain does not produce a burst of identical 404s.
    if (_manifestPromises[key]) return _manifestPromises[key];
    const missedAt = _manifestMisses[key] || 0;
    if (missedAt && Date.now() - missedAt < MANIFEST_MISS_RETRY_MS) return null;
    _manifestPromises[key] = (async () => {
        const res = await fetch(CHAINS[key].manifestUrl + '?t=' + Date.now());
        if (!res.ok) {
            _manifestMisses[key] = Date.now();
            return null;
        }
        const manifest = await res.json();
        const invalid = validateDeploymentManifest(key, manifest);
        if (invalid) {
            console.warn(`[deployment] Refusing stale/invalid ${key} manifest: ${invalid}`);
            _manifestMisses[key] = Date.now();
            return null;
        }
        delete _manifestMisses[key];
        _manifests[key] = manifest;
        return _manifests[key];
    })().finally(() => { delete _manifestPromises[key]; });
    return _manifestPromises[key];
}

/** True when a chain's manifest is already cached or fetchable. */
export async function isChainDeployed(key) {
    return (await loadDeployment(key)) !== null;
}

// Contract addresses for the ACTIVE chain. Mutated in place by
// setActiveChain() so importers holding the object see live values.
export const CONTRACTS = {
    // Event topic hashes for log parsing (chain-independent)
    MintCancelledWithSecretSig: '0xabfd3b3a7e454869f42e528d99f9f2c2c1ad4aa49c0927059dda28aa4e99093d'
};

function _applyDeployment(key) {
    const D = _manifests[key];
    // Accept both shapes:
    //  - curated:  { contracts: {...}, externalContracts: {...}, pool: {...} }
    //  - raw forge output: flat map of addresses (deploy scripts write this)
    const flat = !D.contracts;
    const DC = flat ? D : D.contracts;
    const DE = flat ? D : (D.externalContracts || {});
    const DP = flat ? { uniswapV3Pool: D.pool } : (D.pool || {});
    const DLC = flat ? {} : (D.lpConfig || {});
    // Flat forge manifests carry no lpConfig — the deployer account is the
    // first (usually only) LP vault in a fresh deployment.
    const defaultVault = DLC.defaultLpVault || D.deployer || null;

    CONTRACTS.hub = DC.wsXmrHub;
    CONTRACTS.wsxmrToken = DC.wsXMR;
    CONTRACTS.liquidityRouter = DC.liquidityRouter;
    // Vaults hold the raw collateral token directly — no share/yield
    // wrapper. Prefer the manifest entry, fall back to the known token.
    CONTRACTS.collateralToken = DE.collateral || DC.collateral || CHAINS[key].collateral.address;
    CONTRACTS.uniswapV3Pool = DP.uniswapV3Pool;
    CONTRACTS.nfpm = DE.PancakeV3PositionManager || DE.UniswapV3PositionManager || DE.pcsV3NFPM || DE.uniV3NFPM;
    // Default LP vault to use for mints (the active LP running the LP node)
    CONTRACTS.defaultLpVault = defaultVault;
}

/**
 * Select the active chain. Loads its manifest (first time), repopulates
 * CONTRACTS, and fires 'wrapsynth:chainChanged' so modules can re-render.
 * Throws when the chain isn't deployed yet.
 */
export async function setActiveChain(key) {
    if (!CHAINS[key]) throw new Error(`Unknown chain: ${key}`);
    const manifest = await loadDeployment(key);
    if (!manifest) throw new Error(`Chain ${key} has no deployment manifest yet`);
    const changed = _activeChainKey !== key;
    _activeChainKey = key;
    _applyDeployment(key);
    if (changed) {
        window.dispatchEvent(new CustomEvent('wrapsynth:chainChanged', { detail: { chain: key } }));
    }
    return manifest;
}

/**
 * Asset labels for the active chain — use these for all user-visible
 * collateral/gas token strings (e.g. QQQB on BNB, USDC on Base, SPY on
 * Robinhood). Fallbacks keep pre-selection renders sane.
 */
export const ASSET = {
    get collateral() { return getActiveChain()?.collateral.symbol ?? 'collateral'; },
    get gas() { return getActiveChain()?.nativeCurrency.symbol ?? 'ETH'; },
};

// Vault "collateralShares" are normalized 18-dec units:
//   norm = rawAtomic × collateralScale  =>  human collateral = norm / 1e18
export function normToHuman(norm) {
    return Number(norm) / 1e18;
}

/** Per-chain localStorage key — keeps swaps/history/preferences isolated. */
export function chainScopedKey(base) {
    return `${base}:${_activeChainKey || 'unchained'}`;
}

/** Explorer URL builders for the active chain. */
export function explorerAddressUrl(address) {
    const c = getActiveChain();
    return c ? `${c.explorer}/address/${address}` : '#';
}
export function explorerTxUrl(txHash) {
    const c = getActiveChain();
    return c ? `${c.explorer}/tx/${txHash}` : '#';
}

// Token decimals
export const DECIMALS = {
    wsXMR: 8,      // EVM wsXMR token decimals
    XMR: 12,       // Monero atomic units decimals
    ETH: 18,       // ETH/HYPE decimals
    USD: 18        // off-chain display-price decimals
};

// Monero Network Configuration
export const MONERO_CONFIG = {
    // Default to public mainnet node
    // Users should configure their own node for privacy
    rpcUrl: 'https://xmr-node.cakewallet.com:18081',
    
    // Network type
    networkType: 'mainnet', // 'mainnet', 'testnet', or 'stagenet'
    
    // Public nodes (users can select or add their own)
    publicNodes: {
        // Used by the frontend's read-only daemon RPC (height, tx verification).
        // The browser WASM sweep was removed — XMR is claimed by importing keys
        // into a Monero wallet (GUI/Feather, "Restore from keys").
        mainnet: [
            // Independent operators. Burn auto-confirmation requires agreement
            // across at least two endpoints; users handling size should prefer
            // their own local monerod over any public node list.
            'https://xmr-node.cakewallet.com:18081',
            'https://xmr.nodely.dev:18089',
            'https://kowalski.fiatfaucet.com',
            'https://rpc.monerosafe.com'
        ],
        stagenet: [
            'http://stagenet.xmr-tw.org:38081',
            'http://stagenet.community.xmr.to:38081'
        ],
        testnet: [
            'http://testnet.xmr-tw.org:28081'
        ]
    },
    
    // Wallet refresh interval (ms)
    refreshInterval: 10000, // 10 seconds
    
    // Transaction confirmation blocks
    confirmations: 10
};

// Swap parameters
export const SWAP_CONFIG = {
    minMintAmount: 0.01, // Minimum XMR to mint
    minBurnAmount: 0.0001, // Matches contract MIN_BURN_AMOUNT = 1e4 (8 decimals)
    defaultTimeout: 7200, // 2 hours in seconds (matches MAX_MINT_TIMEOUT)
    pollInterval: 5000, // 5 seconds
    maxRetries: 3
};

// Storage keys for localStorage
export const STORAGE_KEYS = {
    activeSwap: 'phantom_active_swap',
    swapHistory: 'phantom_swap_history',
    userPreferences: 'phantom_preferences'
};

// Raw ABI for complex return types (parseAbi doesn't support tuples)
export const RAW_ABIS = {
    getVault: {
        inputs: [{ name: 'lpAddress', type: 'address' }],
        name: 'getVault',
        outputs: [{
            components: [
                { name: 'lpAddress', type: 'address' },
                { name: 'collateralShares', type: 'uint256' },
                { name: 'lockedCollateral', type: 'uint256' },
                { name: 'normalizedDebt', type: 'uint256' },
                { name: 'pendingDebt', type: 'uint256' },
                { name: 'thresholdSharesPerWsxmr', type: 'uint256' },
                { name: 'maxMintWsxmr', type: 'uint256' },
                { name: 'mintGriefingDeposit', type: 'uint256' },
                { name: 'mintFeeBps', type: 'uint16' },
                { name: 'burnRewardBps', type: 'uint16' },
                { name: 'liquidationNonce', type: 'uint256' },
                { name: 'mintNonce', type: 'uint256' },
                { name: 'minBurnAmount', type: 'uint256' },
                { name: 'active', type: 'bool' },
                { name: 'deployedCollateral', type: 'uint256' },
                { name: 'deployedWsxmr', type: 'uint256' },
                { name: 'maxCoLPRangeBps', type: 'uint16' },
                { name: 'mintTimeoutBlocks', type: 'uint256' },
                { name: 'burnTimeoutBlocks', type: 'uint256' },
                { name: 'pendingMintCount', type: 'uint256' },
                { name: 'maxDebtWsxmr', type: 'uint256' },
                { name: 'interLPPayableTotal', type: 'uint256' },
                { name: 'interLPReceivableTotal', type: 'uint256' }
            ],
            name: '',
            type: 'tuple'
        }],
        stateMutability: 'view',
        type: 'function'
    },
    getMintRequest: {
        inputs: [{ name: 'requestId', type: 'bytes32' }],
        name: 'getMintRequest',
        outputs: [{
            components: [
                { name: 'requestId', type: 'bytes32' },
                { name: 'initiator', type: 'address' },
                { name: 'recipient', type: 'address' },
                { name: 'lpVault', type: 'address' },
                { name: 'xmrAmount', type: 'uint256' },
                { name: 'wsxmrAmount', type: 'uint256' },
                { name: 'feeAmount', type: 'uint256' },
                { name: 'claimCommitment', type: 'bytes32' },
                { name: 'userPublicKey', type: 'bytes32' },
                { name: 'timeout', type: 'uint256' },
                { name: 'griefingDeposit', type: 'uint256' },
                { name: 'normalizedDebtAmount', type: 'uint256' },
                { name: 'vaultMintNonce', type: 'uint256' },
                { name: 'lpCommitment', type: 'bytes32' },
                { name: 'revealedSecret', type: 'bytes32' },
                { name: 'status', type: 'uint8' },
                { name: 'lockedCollateral', type: 'uint256' },
                { name: 'thresholdAtReady', type: 'uint256' }
            ],
            name: '',
            type: 'tuple'
        }],
        stateMutability: 'view',
        type: 'function'
    },
    getPositionMetadata: {
        inputs: [{ name: 'tokenId', type: 'uint256' }],
        name: 'getPositionMetadata',
        outputs: [{
            components: [
                { name: 'vaultOwner', type: 'address' },
                { name: 'user', type: 'address' },
                { name: 'collateralOriginal', type: 'uint256' },
                { name: 'wsxmrOriginal', type: 'uint256' },
                { name: 'tickLower', type: 'int24' },
                { name: 'tickUpper', type: 'int24' },
                { name: 'liquidity', type: 'uint128' },
                { name: 'createdAt', type: 'uint256' }
            ],
            name: '',
            type: 'tuple'
        }],
        stateMutability: 'view',
        type: 'function'
    },
    getUserPositions: {
        inputs: [{ name: 'user', type: 'address' }],
        name: 'getUserPositions',
        outputs: [{ name: '', type: 'uint256[]' }],
        stateMutability: 'view',
        type: 'function'
    },
    getBurnRequest: {
        inputs: [{ name: 'requestId', type: 'bytes32' }],
        name: 'getBurnRequest',
        outputs: [{
            components: [
                { name: 'requestId', type: 'bytes32' },
                { name: 'user', type: 'address' },
                { name: 'lpVault', type: 'address' },
                { name: 'wsxmrAmount', type: 'uint256' },
                { name: 'xmrAmount', type: 'uint256' },
                { name: 'lockedCollateral', type: 'uint256' },
                { name: 'rewardCollateral', type: 'uint256' },
                { name: 'secretHash', type: 'bytes32' },
                { name: 'deadline', type: 'uint256' },
                { name: 'vaultLiquidationNonce', type: 'uint256' },
                { name: 'normalizedDebtAmount', type: 'uint256' },
                { name: 'status', type: 'uint8' },
                { name: 'issuerVault', type: 'address' },
                { name: 'userClaimCommitment', type: 'bytes32' },
                { name: 'userPublicKey', type: 'bytes32' },
                { name: 'userViewKey', type: 'bytes32' },
                { name: 'thresholdAtRequest', type: 'uint256' },
                { name: 'revealedSecret', type: 'bytes32' }
            ],
            name: '',
            type: 'tuple'
        }],
        stateMutability: 'view',
        type: 'function'
    },
    getCoLPRequest: {
        inputs: [{ name: 'requestId', type: 'bytes32' }],
        name: 'getCoLPRequest',
        outputs: [{
            components: [
                { name: 'requestId', type: 'bytes32' },
                { name: 'lpVault', type: 'address' },
                { name: 'user', type: 'address' },
                { name: 'wsxmrAmount', type: 'uint256' },
                { name: 'deadline', type: 'uint256' },
                { name: 'tokenId', type: 'uint256' },
                { name: 'status', type: 'uint8' }
            ],
            name: '',
            type: 'tuple'
        }],
        stateMutability: 'view',
        type: 'function'
    }
};

// Contract ABIs (minimal, only what we need)
export const ABIS = {
    hub: [
        // Mint flow
        'function initiateMint(address lpVault, address recipient, uint256 xmrAmount, bytes32 claimCommitment, bytes32 userPublicKey) external payable returns (bytes32 requestId)',
        'function provideLPKey(bytes32 requestId, bytes32 lpPublicSpendKey, bytes32 lpPublicViewKey, bytes32 lpCommitment) external',
        'function setMintReady(bytes32 requestId) external',
        'function revealSecret(bytes32 requestId, bytes32 secret) external',
        'function finalizeMint(bytes32 requestId) external',
        'function cancelMint(bytes32 requestId, bytes32 userSecret) external',
        'function claimGriefingDeposit(bytes32 requestId, bytes32 lpSecret) external',
        'function sweepUnclaimedExpiredMint(bytes32 requestId) external',
        'function abandonKeyProvidedMint(bytes32 requestId, bytes32 lpSecret) external',
        'function reclaimParkedDeposit(bytes32 requestId) external',
        'function abandonProposedBurn(bytes32 requestId) external',
        'function lpPublicKeys(bytes32 requestId) external view returns (bytes32)',
        'function lpPublicViewKeys(bytes32 requestId) external view returns (bytes32)',
        'function burnLpPublicKeys(bytes32 requestId) external view returns (bytes32)',
        'function burnLpPublicViewKeys(bytes32 requestId) external view returns (bytes32)',
        'function getUserMintRequests(address user) external view returns (bytes32[])',
        'function getVaultPendingMints(address lpVault) external view returns (bytes32[])',
        'function calculateWsxmrAmount(uint256 xmrAmount) external pure returns (uint256)',
        'function calculateMintFee(address lpVault, uint256 wsxmrAmount) external view returns (uint256)',
        'function calculateBurnCollateral(address lpVault, uint256 wsxmrAmount) external view returns (uint256 baseLock, uint256 rewardLock)',

        // Burn flow — 4-step: requestBurn → proposeHash → confirmMoneroLock → finalizeBurn
        'function requestBurn(uint256 wsxmrAmount, address lpVault, address user, bytes32 claimCommitment, bytes32 userPublicKey, bytes32 userViewKey) external returns (bytes32 requestId)',
        'function proposeHash(bytes32 requestId, bytes32 secretHash, bytes32 lpPublicSpendKey, bytes32 lpPublicViewKey) external',
        'function confirmMoneroLock(bytes32 requestId) external',
        'function finalizeBurn(bytes32 requestId, bytes32 secret) external',
        'function revealBurnSecret(bytes32 requestId, bytes32 secret) external',
        'function settleBurn(bytes32 requestId) external',
        'function claimSlashedCollateral(bytes32 requestId, bytes32 userSecret) external',
        'function refundCommittedBurn(bytes32 requestId, bytes32 userSecret) external',
        'function requestBurnWithIssuer(uint256 wsxmrAmount, address lpVault, address issuerVault, address user, bytes32 claimCommitment, bytes32 userPublicKey, bytes32 userViewKey) external returns (bytes32 requestId)',
        'function settleInterLPClaim(bytes32 claimId) external',
        'function confirmInterLPClaimSettled(bytes32 claimId) external',
        'function claimInterLPCollateral(bytes32 claimId) external',
        'function getInterLPClaim(bytes32 claimId) external view returns ((bytes32 claimId, address issuerVault, address claimantVault, uint256 wsxmrAmount, uint256 insuranceCollateral, uint256 deadline, bool settled, bool collateralClaimed))',
        'function getIssuerInterLPClaims(address vault) external view returns (bytes32[])',
        'function getClaimantInterLPClaims(address vault) external view returns (bytes32[])',
        'function getUserBurnRequests(address user) external view returns (bytes32[])',
        'function getVaultBurnRequests(address vault) external view returns (bytes32[])',

        // Vault (LP-side) — collateral is the raw token; "shares" amounts are
        // normalized 18-dec units (raw × collateralScale).
        'function createVault() external',
        'function deactivateVault() external',
        'function depositCollateral(uint256 amount) external',
        'function withdrawCollateral(uint256 shares) external',
        'function repayDebt(uint256 wsxmrAmount) external',
        'function setThreshold(uint256 newThreshold) external',
        'function setMaxMintWsxmr(uint256 maxMintWsxmr) external',
        'function setMaxDebtWsxmr(uint256 maxDebtWsxmr) external',
        'function setMintGriefingDeposit(uint256 deposit) external',
        'function setVaultMarketMetrics(uint16 mintFeeBps, uint16 burnRewardBps) external',
        'function setMinBurnAmount(uint256 minAmount) external',
        'function withdrawReturns(address token) external',
        'function getVaultHealth(address lpAddress) external view returns (uint256 ratio)',
        'function getVaultHealthV2(address lpAddress) external view returns (uint256 ratio)',
        'function getVaultDebt(address lpAddress) external view returns (uint256)',
        'function getMintCapacity(address lpVault) external view returns (uint256 maxWsxmrAmount)',
        'function getVaultCount() external view returns (uint256)',
        'function vaultList(uint256 index) external view returns (address)',
        'function getPendingReturns(address user, address token) external view returns (uint256)',
        'function hasActiveVault(address lpAddress) external view returns (bool)',
        'function isVaultLiquidatable(address lpAddress) external view returns (bool)',
        'function isVaultLiquidatableV2(address lpAddress) external view returns (bool)',
        'function endogenousRiskPool() external view returns (address)',
        'function endogenousMinLiquidity() external view returns (uint256)',
        'function protocolCoLPLiquidity() external view returns (uint256)',

        // Co-LP operations (100% on-chain request/fulfill/cancel — no LP HTTP)
        'function userOpenCoLP(address lpVault, uint256 wsxmrAmount, uint256 collateralAmount, uint256 deadline) external returns (uint256 tokenId)',
        'function requestCoLP(address lpVault, uint256 wsxmrAmount, uint256 deadline) external returns (bytes32 requestId)',
        'function fulfillCoLP(bytes32 requestId, uint256 collateralAmount, int24 referenceTick) external returns (uint256 tokenId)',
        'function cancelCoLPRequest(bytes32 requestId) external',
        'function getCoLPQuoteCollateralAmount(uint256 wsxmrAmount, int24 referenceTick) external view returns (uint256)',
        'event CoLPRequested(bytes32 indexed requestId, address indexed vault, address indexed user, uint256 wsxmrAmount, uint256 deadline)',
        'event CoLPFulfilled(bytes32 indexed requestId, uint256 indexed tokenId)',
        'event CoLPCancelled(bytes32 indexed requestId, address indexed user, uint256 wsxmrAmount)',
        'function unwindCoLP(uint256 tokenId, uint256 deadline) external',
        'function collectCoLPFees(uint256 tokenId) external',
        'function rebalanceCoLP(uint256 tokenId, uint16 newRangeBps, uint256 deadline) external',
        'function getCoLPCapacity(address lpVault) external view returns (uint256 maxWsxmrAcceptable)',
        'function getUserPositions(address user) external view returns (uint256[])',
        'function setMaxCoLPRange(uint16 newMaxBps) external',

        // Errors (so viem can decode reverts instead of showing "internal error")
        'error RefundFailed()',
        'error VaultDoesNotExist()',
        'error ZeroAmount()',
        'error InsufficientLPBuffer()',
        'error DeadlineExpired()',
        'error Unauthorized()',
        'error ReentrancyGuard()',
        'error ZeroAddress()',
        'error AlreadyInitialized()',
        'error InvalidRange()',
        'error PositionNotFound()',
        'error InsufficientCollateral()',
        'error InsufficientDebt()',
        'error InsufficientBond()',
        'error InvalidValue()',
        'error InvalidSecret()',
        'error InvalidStatus()',
        'error OnlyHub()',
        'error BelowMinimumBurn()',
        'error MaxBurnRequestsReached()',
        'error BurnAlreadyExists()',
        'error OnlyUserCanInitiate()',
        'error OnlyRouter()',
        'error DeadlineNotExpired()',
        'error GracePeriodOnlyUser()',
        'error BurnInvalidatedByLiquidation()',
        'error InvalidCommitment()',
        'error InvalidTimeout()',
        'error InsufficientDeposit()',
        'error MintAlreadyExists()',
        'error TimeoutNotReached()',
        'error VaultAlreadyExists()',
        'error MaxVaultsReached()',
        'error ExceedsMaxMargin()',
        'error ETHTransferFailed()',
        'error VaultHealthy()',
        'error CancelBurnsFirst()',
        'error InvalidPoolFeeTier()',
        'error CooldownActive()',
        'error InvalidConfig()',
        'error PoolNotInitialized()',
        'error PoolAlreadyInitialized()',
        'error BelowMinThreshold()',
        'error BelowMinimumBurn()',
        'error BurnExceedsVaultDebt()',
        'error InvalidUserSecret()',
        'error PendingMintLock()',
        'error NoEvictableVaultFound()',
        'error KickActive()',
        'error NoActiveKick()',
        'error KickOnCooldown()',
        'error BidNotOpen()',
        'error AuctionNotEnded()',
        'error VaultIsFrozen()',
        'error NoReauctionAvailable()',
        'error VaultHasDebt()',
        'error VaultHasCollateral()',
        'error VaultHasLockedCollateral()',
        'error VaultHasPositions()',
        'error SlippageExceeded()',

        // Liquidation auction (bonded kicks + Dutch haircut — trigger-gated when endogenous pricing is active)
        'function kick(address lpVault) external',
        'function bid(address lpVault) external',
        'function reauction(address lpVault) external',
        'function resolveKick(address lpVault) external',
        'function openAuction(address lpVault) external',
        'function backstopVault(address oldVault) external',
        'function auctionState(address lpVault) external view returns (bool active, uint8 phase, uint256 xBps, uint256 offeredCollateral, uint256 bond, address kicker, uint256 auctionEnd, bool frozen)',
        'function getKickBond(address lpVault) external view returns (uint256)',
        'function vaultFrozen(address lpVault) external view returns (bool)',
        'function globalDebtIndex() external view returns (uint256)',

        // Events
        'event MintInitiated(bytes32 indexed requestId, address indexed initiator, address indexed recipient, address lpVault, uint256 xmrAmount, uint256 wsxmrAmount, uint256 feeAmount, bytes32 claimCommitment, bytes32 userPublicKey, uint256 timeout)',
        'event LPKeyProvided(bytes32 indexed requestId, bytes32 lpPublicSpendKey, bytes32 lpPublicViewKey)',
        'event MintReady(bytes32 indexed requestId, bytes32 lpCommitment)',
        'event MintFinalized(bytes32 indexed requestId, bytes32 secret)',
        'event MintCancelled(bytes32 indexed requestId)',
        'event MintCancelledWithSecret(bytes32 indexed requestId, bytes32 userSecret)',
        'event MintExpiredReady(bytes32 indexed requestId)',
        'event MintCollateralLocked(bytes32 indexed requestId, uint256 lockedCollateral)',
        'event GriefingDepositClaimed(bytes32 indexed requestId, bytes32 lpSecret)',
        'event MintCollateralSlashed(bytes32 indexed requestId, uint256 slashedCollateral)',
        'event BurnRequested(bytes32 indexed requestId, address indexed user, address indexed lpVault, uint256 wsxmrAmount, uint256 xmrAmount, uint256 rewardCollateral, bytes32 claimCommitment, bytes32 userPublicKey, bytes32 userViewKey)',
        'event HashProposed(bytes32 indexed requestId, bytes32 secretHash, bytes32 lpPublicSpendKey, bytes32 lpPublicViewKey)',
        'event BurnCommitted(bytes32 indexed requestId, uint256 deadline)',
        'event BurnFinalized(bytes32 indexed requestId, bytes32 secret, uint256 rewardPaid)',
        'event BurnSlashed(bytes32 indexed requestId, address indexed user, uint256 collateralSeized, bytes32 userSecret)',
        'event BurnCancelled(bytes32 indexed requestId)',
        'event VaultCreated(address indexed lpAddress)',
        'event CollateralDeposited(address indexed lpAddress, uint256 underlyingAmount, uint256 shares)',
        'event CollateralWithdrawn(address indexed lpAddress, uint256 underlyingAmount, uint256 shares)',
        'event ThresholdUpdated(address indexed lpVault, uint256 newThreshold)',
        'event MaxMintWsxmrUpdated(address indexed lpVault, uint256 newMaxMintWsxmr)',
        'event DebtRepaid(address indexed lpVault, uint256 wsxmrAmount)',
        'event KickStarted(address indexed vault, address indexed kicker, uint256 bond, uint256 auctionEnd)',
        'event ReauctionStarted(address indexed vault, address indexed kicker, uint256 bond, uint256 auctionEnd)',
        'event KickCancelled(address indexed vault, address indexed kicker, uint256 bond, bool bondToLP)',
        'event AuctionOpened(address indexed vault, uint256 offeredCollateral)',
        'event AuctionSettled(address indexed vault, address indexed bidder, uint256 debtCleared, uint256 clearingXBps, uint256 bidderCollateral, uint256 kickerPayout, bool wrongfulKick)',
        'event VaultFrozen(address indexed vault)',
        'event VaultBackstopped(address indexed oldVault, address indexed newVault, uint256 debtAssumed, uint256 collateralAbsorbed)'
    ],

    liquidityRouter: [
        // Diamond-only Uniswap V3 helper — co-LP calls route through the hub.
        'function poolInitialized() external view returns (bool)',
        'function token0() external view returns (address)',
        'function token1() external view returns (address)',
        'function isPositionOutOfRange(uint256 tokenId) external view returns (bool)',
        'function getPositionAmountsAtSpot(uint256 tokenId) external view returns (uint256 amount0, uint256 amount1)'
    ],

    wsxmr: [
        'function balanceOf(address account) external view returns (uint256)',
        'function decimals() external view returns (uint8)',
        'function approve(address spender, uint256 amount) external returns (bool)',
        'function allowance(address owner, address spender) external view returns (uint256)',
        'function transfer(address to, uint256 amount) external returns (bool)',
        'function totalSupply() external view returns (uint256)'
    ]
};

// EIP-191 message prefix for deterministic signing
export const MESSAGE_PREFIX = 'Phantom Agent Swap Authorization';

// Helper to create deterministic message for signing
export function createSwapMessage(address, action, amount, destination = null) {
    const parts = [
        MESSAGE_PREFIX,
        `Address: ${address}`,
        `Action: ${action}`,
        `Amount: ${amount}`
    ];
    
    if (destination) {
        parts.push(`Destination: ${destination}`);
    }
    
    parts.push(`Timestamp: ${Date.now()}`);
    
    return parts.join('\n');
}
