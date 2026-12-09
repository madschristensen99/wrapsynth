// Account page: balances + on-chain history
import {
  initializeClients,
  connectWallet,
  ensureConnected,
  getPublicClient,
  getUserAddress,
  getWsXmrBalance,
  getNativeBalance,
  readHub,
  getPastEvents,
  onAccountsChanged
} from './viemClient.js?v=3.74';
import { CONTRACTS, DECIMALS, ASSET, explorerTxUrl, getActiveChain } from './config.js?v=3.74';
import { bootChain, initChainPicker } from './chainPicker.js?v=3.76';
import { parseAbi, formatUnits } from 'https://esm.sh/viem@2.7.0';

const TRANSFER_ABI = ['event Transfer(address indexed from, address indexed to, uint256 value)'];
const MINT_EVENT_ABI = ['event MintInitiated(bytes32 indexed requestId, address indexed initiator, address indexed recipient, address lpVault, uint256 xmrAmount, uint256 wsxmrAmount, uint256 feeAmount, bytes32 claimCommitment, bytes32 userPublicKey, uint256 timeout)'];
const BURN_EVENT_ABI = ['event BurnRequested(bytes32 indexed requestId, address indexed user, address indexed lpVault, uint256 wsxmrAmount, uint256 xmrAmount, uint256 rewardCollateral, bytes32 claimCommitment, bytes32 userPublicKey, bytes32 userViewKey)'];

let allHistory = [];
let currentFilter = 'all';
let activeSolanaSdk = null;
let activeSolanaOwner = null;

/* ── Init ── */
async function init() {
  const chainKey = await bootChain();
  if (!chainKey) return;
  const cfg = getActiveChain();
  if (cfg) {
    document.getElementById('chain-pill').textContent = cfg.name;
    document.getElementById('acct-gas-label').textContent = `${cfg.nativeCurrency.symbol} Balance`;
  }
  await initChainPicker(document.getElementById('chain-select'));
  // Simplest correct behavior for this read-only page: a chain switch
  // re-boots everything (fresh clients, fresh history scan).
  window.addEventListener('wrapsynth:chainChanged', (event) => {
    const nextChain = event.detail?.chain;
    if (nextChain && nextChain !== chainKey) location.reload();
  });
  if (cfg?.evm === false) {
    await initSolanaAccount();
    return;
  }
  await initializeClients();
  const address = await ensureConnected();

  if (address) {
    await loadAccount(address);
  } else {
    showConnectPrompt();
  }

  // Listen for account changes
  let disconnectTimer = null;
  onAccountsChanged(async (newAddr) => {
    if (newAddr) {
      clearTimeout(disconnectTimer);
      await loadAccount(newAddr);
      return;
    }
    clearTimeout(disconnectTimer);
    disconnectTimer = setTimeout(async () => {
      try {
        const accounts = await window.ethereum?.request({ method: 'eth_accounts' });
        if (accounts && accounts.length > 0) return;
      } catch { /* provider busy; fall through to disconnected UI */ }
      showConnectPrompt();
    }, 600);
  });

  wireCommonAccountUi(async () => {
    const addr = await connectWallet();
    await loadAccount(addr);
  });
}

function wireCommonAccountUi(onConnect) {
  // Connect button
  const connectBtn = document.getElementById('connect-wallet');
  if (connectBtn) {
    connectBtn.addEventListener('click', async () => {
      const label = connectBtn.textContent;
      connectBtn.disabled = true;
      connectBtn.textContent = 'Connecting…';
      try {
        await onConnect();
      } catch (e) {
        console.error('Connect failed:', e);
      } finally {
        connectBtn.disabled = false;
        connectBtn.textContent = label;
      }
    });
  }

  // Copy address
  const copyBtn = document.getElementById('copy-address');
  if (copyBtn) {
    copyBtn.addEventListener('click', () => {
      const addr = document.getElementById('acct-address').textContent;
      navigator.clipboard.writeText(addr).then(() => {
        const old = copyBtn.textContent;
        copyBtn.textContent = 'Copied';
        setTimeout(() => (copyBtn.textContent = old), 1200);
      });
    });
  }

  // History tabs
  document.querySelectorAll('.history-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.history-tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      currentFilter = tab.dataset.filter;
      renderHistory();
    });
  });
}

/* ── UI helpers ── */
function showConnectPrompt() {
  document.getElementById('connect-prompt').classList.remove('hidden');
  document.getElementById('account-content').classList.add('hidden');
}

function showAccountContent() {
  document.getElementById('connect-prompt').classList.add('hidden');
  document.getElementById('account-content').classList.remove('hidden');
}

function formatAddr(addr) {
  if (!addr) return '';
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

function formatToken(value, decimals = 8) {
  if (!value) return '0';
  const str = value.toString().padStart(decimals + 1, '0');
  const whole = str.slice(0, -decimals) || '0';
  const frac = str.slice(-decimals).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}

function formatHype(value) {
  if (!value) return '0';
  return parseFloat(formatUnits(value, 18)).toFixed(4);
}

function tsLabel(ts) {
  if (!ts) return 'Unknown';
  const d = new Date(ts * 1000);
  const now = new Date();
  const diff = now - d;
  const mins = Math.floor(diff / 60000);
  const hrs = Math.floor(diff / 3600000);
  const days = Math.floor(diff / 86400000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  if (hrs < 24) return `${hrs}h ago`;
  if (days < 7) return `${days}d ago`;
  return d.toLocaleDateString();
}

const MINT_STATUS = {
  0: { label: 'Invalid', class: 'status-unknown' },
  1: { label: 'Pending', class: 'status-initiated' },
  2: { label: 'Key Provided', class: 'status-proposed' },
  3: { label: 'Ready', class: 'status-committed' },
  4: { label: 'Secret Revealed', class: 'status-committed' },
  5: { label: 'Completed', class: 'status-completed' },
  6: { label: 'Cancelled', class: 'status-cancelled' },
  7: { label: 'Expired', class: 'status-cancelled' }
};

const BURN_STATUS = {
  0: { label: 'Requested', class: 'status-initiated' },
  1: { label: 'Requested', class: 'status-initiated' },
  2: { label: 'Hash Proposed', class: 'status-proposed' },
  3: { label: 'Committed', class: 'status-committed' },
  4: { label: 'Completed', class: 'status-completed' },
  5: { label: 'Slashed', class: 'status-slashed' },
  6: { label: 'Cancelled', class: 'status-cancelled' }
};

/* ── Solana account support ── */
const SOL_MINT_STATUS = {
  invalid: { label: 'Invalid', class: 'status-unknown' },
  pending: { label: 'Pending', class: 'status-initiated' },
  keyProvided: { label: 'Key Provided', class: 'status-proposed' },
  ready: { label: 'Ready', class: 'status-committed' },
  secretRevealed: { label: 'Secret Revealed', class: 'status-committed' },
  completed: { label: 'Completed', class: 'status-completed' },
  cancelled: { label: 'Cancelled', class: 'status-cancelled' },
  keyCancelled: { label: 'Key Cancelled', class: 'status-cancelled' },
  expiredReady: { label: 'Expired', class: 'status-cancelled' },
};

const SOL_BURN_STATUS = {
  invalid: { label: 'Invalid', class: 'status-unknown' },
  requested: { label: 'Requested', class: 'status-initiated' },
  proposed: { label: 'Hash Proposed', class: 'status-proposed' },
  committed: { label: 'Committed', class: 'status-committed' },
  completed: { label: 'Completed', class: 'status-completed' },
  slashed: { label: 'Slashed', class: 'status-slashed' },
  cancelled: { label: 'Cancelled', class: 'status-cancelled' },
};

const solBytesHex = (arr) => Array.from(arr || [], (b) => b.toString(16).padStart(2, '0')).join('');
const solNum = (x) => Number(x?.toString?.() ?? x ?? 0);
const solBig = (x) => BigInt(x?.toString?.() ?? x ?? 0);

function getSolanaProvider() {
  const candidates = [window.phantom?.solana, window.solana];
  return candidates.find((p) =>
    p && typeof p.connect === 'function' && typeof p.signTransaction === 'function'
  ) || null;
}

function solanaExplorerUrl(kind, addr, sdk) {
  const chain = getActiveChain();
  const cluster = sdk?.cfg?.raw?.cluster || chain?.solana?.cluster || 'devnet';
  return `${chain?.explorer || 'https://solscan.io'}/${kind}/${addr}?cluster=${cluster}`;
}

async function initSolanaAccount() {
  const prompt = document.getElementById('connect-prompt');
  if (prompt) {
    prompt.innerHTML = `
      <h2 class="account-title" style="margin-bottom:12px">Connect Phantom</h2>
      <p style="color:var(--muted);font-size:14px;margin-bottom:20px">Connect Phantom to view your Solana devnet balances and wsXMR request history.</p>
      <button class="connect" id="connect-wallet">Connect Phantom</button>`;
  }
  showConnectPrompt();

  let sdk;
  try {
    sdk = await import('./solana/sdk.js?v=10');
    activeSolanaSdk = sdk;
  } catch (e) {
    console.error('Solana SDK load failed:', e);
    if (prompt) prompt.innerHTML = `<p style="color:var(--red)">Solana account module failed to load. Refresh or return to the <a href="app.html">app page</a>.</p>`;
    return;
  }

  const connectAndLoad = async () => {
    const prov = getSolanaProvider();
    if (!prov) {
      window.open('https://phantom.com', '_blank');
      throw new Error('No Solana wallet detected — install Phantom and reload');
    }
    const resp = await Promise.race([
      prov.connect(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('connect timed out — wallet popup never appeared?')), 90000)),
    ]);
    const pk = resp?.publicKey || prov.publicKey;
    if (!pk) throw new Error('wallet did not return a public key');
    await loadSolanaAccount(pk.toBase58(), sdk);
  };

  wireCommonAccountUi(connectAndLoad);

  const prov = getSolanaProvider();
  if (!prov) {
    if (prompt) {
      prompt.innerHTML = `
        <h2 class="account-title" style="margin-bottom:12px">Phantom not detected</h2>
        <p style="color:var(--muted);font-size:14px;margin-bottom:20px">Install <a href="https://phantom.com" target="_blank" rel="noopener" style="color:var(--teal)">Phantom</a>, enable it for this site, then reload. Devnet is recommended for this deployment.</p>
        <button class="connect" id="connect-wallet" onclick="location.reload()">Check again</button>`;
    }
    return;
  }

  prov.on?.('accountChanged', async (pk) => {
    if (pk) await loadSolanaAccount(pk.toBase58(), sdk).catch(console.error);
    else showConnectPrompt();
  });

  try {
    const resp = await prov.connect({ onlyIfTrusted: true });
    const pk = resp?.publicKey || prov.publicKey;
    if (pk) await loadSolanaAccount(pk.toBase58(), sdk);
  } catch { /* user gesture required */ }
}

async function loadSolanaAccount(address, sdk) {
  showAccountContent();
  document.getElementById('acct-address').textContent = address;
  const owner = new sdk.web3.PublicKey(address);
  activeSolanaOwner = owner;

  try {
    const lamports = await sdk.conn.getBalance(owner);
    document.getElementById('acct-xdai').textContent = (lamports / sdk.web3.LAMPORTS_PER_SOL).toFixed(4) + ' SOL';
  } catch {
    document.getElementById('acct-xdai').textContent = '--';
  }

  try {
    const ata = sdk.splToken.getAssociatedTokenAddressSync(
      sdk.cfg.wsxmrMint, owner, true, sdk.splToken.TOKEN_2022_PROGRAM_ID
    );
    const token = await sdk.splToken.getAccount(sdk.conn, ata, undefined, sdk.splToken.TOKEN_2022_PROGRAM_ID);
    document.getElementById('acct-wsxmr').textContent = formatToken(solBig(token.amount), 8) + ' wsXMR';
  } catch {
    document.getElementById('acct-wsxmr').textContent = '0 wsXMR';
  }

  await loadSolanaHistory(owner, sdk);
}

async function loadSolanaHistory(owner, sdk) {
  const list = document.getElementById('history-list');
  list.innerHTML = '<div class="history-empty">Loading Solana history...</div>';
  allHistory = [];

  const requests = await fetchSolanaRequestHistory(owner, sdk).catch((e) => {
    console.warn('Solana request scan failed:', e);
    return [];
  });
  allHistory = requests;
  allHistory.sort((a, b) => (b.timestamp || b._deadline || 0) - (a.timestamp || a._deadline || 0));
  renderHistory();

  try {
    const transfers = await Promise.race([
      fetchSolanaTransferHistory(owner, sdk),
      new Promise((_, reject) => setTimeout(() => reject(new Error('transfer scan timed out')), 20000)),
    ]);
    allHistory = [...allHistory, ...transfers];
    allHistory.sort((a, b) => (b.timestamp || b._deadline || 0) - (a.timestamp || a._deadline || 0));
    renderHistory();
  } catch (e) {
    console.warn('Solana transfers failed (history still shows mints/burns):', e);
  }
}

async function fetchSolanaRequestHistory(owner, sdk) {
  const scanOpts = { sigLimit: 250, txConcurrency: 5 };
  const rows = new Map();

  const addRow = (kind, row) => {
    try {
      const id = solBytesHex(row.account.requestId);
      if (id) rows.set(`${kind}:${id}`, { kind, row });
    } catch {}
  };

  try {
    const scanned = await sdk.accounts.scanUserRequestsViaSignatures(
      sdk.conn, sdk.program, owner, scanOpts
    );
    for (const row of scanned.mints) addRow('mint', row);
    for (const row of scanned.burns) addRow('burn', row);
  } catch (e) {
    console.warn('Solana signature scan failed; trying local recovery index:', e);
  }

  // Request accounts initiated in this browser persist their PDA in localStorage.
  // Merge those in so older requests are still visible beyond the signature-scan window.
  for (const key of Object.keys(localStorage)) {
    const kind = key.startsWith('sol-mint-') ? 'mint' : key.startsWith('sol-burn-') ? 'burn' : null;
    if (!kind) continue;
    try {
      const parsed = JSON.parse(localStorage.getItem(key));
      const pubkey = new sdk.web3.PublicKey(parsed.pda);
      const account = kind === 'mint'
        ? await sdk.program.account.mintRequest.fetch(pubkey)
        : await sdk.program.account.burnRequest.fetch(pubkey);
      const ownerMatches = kind === 'mint' ? account.initiator.equals(owner) : account.user.equals(owner);
      if (ownerMatches) {
        const id = solBytesHex(account.requestId);
        if (!rows.has(`${kind}:${id}`)) rows.set(`${kind}:${id}`, { kind, row: { publicKey: pubkey, account, blockTime: 0 } });
      }
    } catch {}
  }

  return [...rows.values()].map(({ kind, row }) => solanaRequestHistoryItem(kind, row, sdk));
}

function solanaRequestHistoryItem(kind, row, sdk) {
  const acc = row.account;
  const id = solBytesHex(acc.requestId);
  const statusKey = sdk.accounts.statusName(acc.status) || 'invalid';
  const statusInfo = (kind === 'mint' ? SOL_MINT_STATUS : SOL_BURN_STATUS)[statusKey]
    || { label: statusKey, class: 'status-unknown' };
  const xmr = formatToken(solBig(acc.xmrAmount), 12);
  const wsxmr = formatToken(solBig(acc.wsxmrAmount), 8);
  const pda = row.publicKey.toBase58();
  const vault = acc.lpVault?.toBase58?.() || '';
  const deadline = solNum(kind === 'mint' ? acc.timeout : acc.deadline);
  const pdaLink = `<a href="${solanaExplorerUrl('account', pda, sdk)}" target="_blank" rel="noopener">${formatAddr(pda)} ↗</a>`;
  const details = [
    { label: 'Request ID', value: formatAddr(id) },
    { label: 'PDA', value: pdaLink },
    { label: 'LP Vault', value: formatAddr(vault) },
  ];
  if (kind === 'mint') details.push({ label: 'Fee', value: formatToken(solBig(acc.feeAmount), 8) + ' wsXMR' });
  else {
    const collDec = getActiveChain()?.collateral?.decimals ?? sdk?.cfg?.collateralDecimals ?? 9;
    const collSym = getActiveChain()?.collateral?.symbol || 'SOL';
    details.push({ label: 'Burn reward', value: `${formatToken(solBig(acc.rewardCollateral), collDec)} ${collSym}` });
  }

  const solanaClaimable = kind === 'burn'
    && statusKey === 'completed'
    && Boolean(solanaBurnSecretHex(id));

  return {
    kind,
    type: kind === 'mint' ? 'Mint' : 'Burn',
    requestId: id,
    amount: kind === 'mint' ? xmr : wsxmr,
    amountLabel: kind === 'mint' ? `${xmr} XMR → ${wsxmr} wsXMR` : `${wsxmr} wsXMR → ${xmr} XMR`,
    vault,
    status: statusInfo.label,
    statusClass: statusInfo.class,
    claimable: solanaClaimable,
    _deadline: deadline,
    timestamp: row.blockTime || 0,
    timestampLabel: row.blockTime ? tsLabel(row.blockTime) : '—',
    details,
  };
}

function normalizeSecretHex(value) {
  if (value == null) return null;
  if (typeof value === 'string') {
    const clean = value.replace(/^0x/, '');
    return /^[0-9a-fA-F]{64}$/.test(clean) ? clean.toLowerCase() : null;
  }
  if (Array.isArray(value) && value.length === 32) {
    return value.map((b) => Number(b).toString(16).padStart(2, '0')).join('');
  }
  if (Array.isArray(value?.data) && value.data.length === 32) return normalizeSecretHex(value.data);
  if (value?.secret != null) return normalizeSecretHex(value.secret);
  return null;
}

function solanaBurnSecretHex(idHex) {
  try {
    const parsed = JSON.parse(localStorage.getItem('sol-burn-' + idHex) || 'null');
    return normalizeSecretHex(parsed?.secret ?? parsed);
  } catch {
    return null;
  }
}

function hexToBytesLocal(hex) {
  const clean = hex.replace(/^0x/, '');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/**
 * Rebuild completed-burn claim keys for the Solana deployment. Solana burn
 * secrets are canonical little-endian scalar bytes; combineSpendKeys expects
 * big-endian user input, so the user half is byte-reversed and the LP half is
 * marked little-endian. This mirrors showSolBurnClaimKeys in solanaApp.js.
 */
async function buildSolanaBurnClaimKeys(requestId) {
  const sdk = activeSolanaSdk;
  if (!sdk) throw new Error('Solana module is not loaded yet — reload the account page and reconnect Phantom.');
  const idHex = requestId.replace(/^0x/, '').toLowerCase();
  const userLe = solanaBurnSecretHex(idHex);
  if (!userLe) {
    throw new Error('This browser does not have the burn recovery secret. Recovery data is browser-local; use the browser/device that created the burn, or restore from the recovery export.');
  }

  let pda;
  try {
    const parsed = JSON.parse(localStorage.getItem('sol-burn-' + idHex) || '{}');
    if (parsed?.pda) pda = new sdk.web3.PublicKey(parsed.pda);
  } catch {}
  if (!pda) {
    const scan = await sdk.accounts.scanUserRequestsViaSignatures(
      sdk.conn,
      sdk.program,
      activeSolanaOwner,
      { sigLimit: 250, txConcurrency: 5 }
    ).catch(() => null);
    const row = scan?.burns?.find((r) => solBytesHex(r.account.requestId) === idHex);
    if (row) pda = row.publicKey;
  }
  if (!pda) throw new Error('Could not locate the burn request account on-chain.');

  const req = await sdk.program.account.burnRequest.fetch(pda);
  const derivedUserPub = solBytesHex(sdk.secrets.computePublicKey(hexToBytesLocal(userLe)));
  if (derivedUserPub !== solBytesHex(req.userPublicKey)) {
    throw new Error('The burn recovery secret in this browser does not match the on-chain burn public key. Do not use imported keys from a mismatched recovery record; restore from the correct recovery export/browser profile.');
  }
  const lpLe = solBytesHex(req.revealedSecret);
  if (!lpLe || Array.from(req.revealedSecret || []).every((b) => b === 0)) {
    throw new Error('The LP has not revealed its secret on-chain yet. The shared XMR is not claimable until the burn is finalized.');
  }

  const [{ combineSpendKeys, reverseHexBytes }, { computeBurnAddress }] = await Promise.all([
    import('./burnSweep.js?v=3.74'),
    import('./moneroCrypto.js?v=3.74'),
  ]);
  const keys = {
    spendKey: combineSpendKeys('0x' + reverseHexBytes(userLe), '0x' + lpLe, true),
    viewKey: userLe,
  };
  const sharedAddress = await computeBurnAddress(
    solBytesHex(req.userPublicKey),
    solBytesHex(req.userViewKey),
    solBytesHex(req.lpPublicSpendKey)
  );

  // Monero restore height is not stored in the burn record. Estimate a safe
  // height from the burn creation timestamp using the ~2 minute block target.
  // A slightly early height only costs extra scan time; it does not affect correctness.
  const hist = allHistory.find((h) => h.kind === 'burn' && h.requestId === idHex);
  let restoreHeight = 0;
  try {
    const { getMoneroRpc } = await import('./moneroRpc.js?v=3.74');
    const tip = await Promise.race([
      getMoneroRpc().getHeight(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('height timeout')), 8000)),
    ]);
    const created = hist?.timestamp || hist?._deadline || 0;
    if (created) {
      const elapsed = Math.max(0, Math.floor(Date.now() / 1000) - created);
      restoreHeight = Math.max(0, tip - Math.ceil(elapsed / 120) - 20);
    } else {
      restoreHeight = Math.max(0, tip - 5000); // conservative ~7 day fallback
    }
  } catch {}

  return { keys, sharedAddress, restoreHeight };
}

function txAccountKeyStrings(tx) {
  const msg = tx.transaction.message;
  const keys = [...(msg.staticAccountKeys ?? msg.accountKeys ?? [])];
  const la = tx.meta?.loadedAddresses;
  if (la) keys.push(...la.writable, ...la.readonly);
  return keys.map((k) => (k.pubkey ?? k).toBase58());
}

async function fetchSolanaTransferHistory(owner, sdk) {
  const mint = sdk.cfg.wsxmrMint;
  const ata = sdk.splToken.getAssociatedTokenAddressSync(
    mint, owner, true, sdk.splToken.TOKEN_2022_PROGRAM_ID
  );
  const sigs = await sdk.conn.getSignaturesForAddress(ata, { limit: 60 });
  const ownerB58 = owner.toBase58();
  const ataB58 = ata.toBase58();
  const items = [];

  for (let i = 0; i < sigs.length; i += 4) {
    const batch = sigs.slice(i, i + 4);
    const txs = await Promise.all(batch.map(async (sig) => ({
      sig,
      tx: await sdk.conn.getTransaction(sig.signature, { maxSupportedTransactionVersion: 0 }).catch(() => null),
    })));
    for (const { sig, tx } of txs) {
      if (!tx || tx.meta?.err) continue;
      const keys = txAccountKeyStrings(tx);
      const ataIndex = keys.indexOf(ataB58);
      if (ataIndex < 0) continue;
      const amountAt = (balances) => {
        const row = (balances || []).find((b) => b.accountIndex === ataIndex && b.mint === mint.toBase58());
        return BigInt(row?.uiTokenAmount?.amount || '0');
      };
      const pre = amountAt(tx.meta.preTokenBalances);
      const post = amountAt(tx.meta.postTokenBalances);
      const delta = post - pre;
      if (delta === 0n) continue;
      const incoming = delta > 0n;
      const abs = delta < 0n ? -delta : delta;
      const timestamp = tx.blockTime || sig.blockTime || 0;
      items.push({
        kind: 'transfer',
        type: incoming ? 'Received wsXMR' : 'Sent wsXMR',
        requestId: sig.signature,
        amount: formatToken(abs, 8),
        amountLabel: `${incoming ? '+' : '-'}${formatToken(abs, 8)} wsXMR`,
        vault: '',
        status: 'Confirmed',
        statusClass: 'status-completed',
        timestamp,
        timestampLabel: tsLabel(timestamp),
        details: [
          { label: 'Token account', value: formatAddr(ataB58) },
          { label: 'Tx', value: `<a href="${solanaExplorerUrl('tx', sig.signature, sdk)}" target="_blank" rel="noopener">${formatAddr(sig.signature)} ↗</a>` },
        ],
      });
    }
  }
  return items;
}

/* ── Load account ── */
async function loadAccount(address) {
  showAccountContent();
  document.getElementById('acct-address').textContent = address;

  // Balances
  try {
    const wsxmr = await getWsXmrBalance(address);
    document.getElementById('acct-wsxmr').textContent = formatToken(wsxmr, DECIMALS.wsXMR) + ' wsXMR';
  } catch (e) {
    document.getElementById('acct-wsxmr').textContent = '--';
  }

  try {
    const xdai = await getNativeBalance(address);
    document.getElementById('acct-xdai').textContent = formatHype(xdai) + ' ' + ASSET.gas;
  } catch (e) {
    document.getElementById('acct-xdai').textContent = '--';
  }

  // History
  await loadHistory(address);
}

/* ── Load history ── */
async function loadHistory(address) {
  const list = document.getElementById('history-list');
  list.innerHTML = '<div class="history-empty">Loading history...</div>';
  allHistory = [];

  // Mints + burns are quick contract reads — render them first so the page
  // never hangs on the slow transfer scan.
  const [mints, burns] = await Promise.all([
    fetchMintHistory(address).catch((e) => { console.warn('Mints failed:', e); return []; }),
    fetchBurnHistory(address).catch((e) => { console.warn('Burns failed:', e); return []; })
  ]);
  allHistory = [...mints, ...burns];
  allHistory.sort((a, b) => (b.timestamp || b._deadline || 0) - (a.timestamp || a._deadline || 0));
  renderHistory();

  // Best-effort: fill in real creation timestamps from events, then re-sort
  // newest-first. Never blocks the render — falls back to contract order.
  await Promise.all([
    enrichWithTimestamps(mints, MINT_EVENT_ABI, 'MintInitiated', 'initiator', address),
    enrichWithTimestamps(burns, BURN_EVENT_ABI, 'BurnRequested', 'user', address)
  ]);
  allHistory.sort((a, b) => (b.timestamp || b._deadline || 0) - (a.timestamp || a._deadline || 0));
  renderHistory();

  // Transfers scan a wide block range — load them separately with a timeout
  // so they can't block the page forever on a flaky RPC.
  try {
    const transfers = await Promise.race([
      fetchTransferHistory(address),
      new Promise((_, reject) => setTimeout(() => reject(new Error('transfer scan timed out')), 15000))
    ]);
    allHistory = [...allHistory, ...transfers];
    allHistory.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    renderHistory();
  } catch (e) {
    console.warn('Transfers failed (history still shows mints/burns):', e);
  }
}

/**
 * Fill in creation timestamps for mint/burn items from their Initiated/Requested
 * events. Scans a tight window around the earliest deadline (creation precedes
 * the deadline) so it stays fast; times out gracefully on flaky RPCs.
 */
async function enrichWithTimestamps(items, eventAbi, eventName, filterField, address) {
  if (!items.length) return;
  try {
    const client = getPublicClient();
    const deadlines = items.map(i => i._deadline).filter(Boolean);
    if (!deadlines.length) return;
    const minDeadline = BigInt(Math.min(...deadlines));
    const fromBlock = minDeadline > 5000n ? minDeadline - 5000n : 0n;

    const events = await Promise.race([
      getPastEvents(CONTRACTS.hub, eventAbi, eventName, fromBlock, 'latest', { [filterField]: address }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('event scan timed out')), 10000))
    ]);

    const blockByReq = new Map();
    for (const ev of events) blockByReq.set(ev.args.requestId, ev.blockNumber);
    const tss = await fetchBlockTimestamps([...new Set(blockByReq.values())]);
    for (const item of items) {
      const bn = blockByReq.get(item.requestId);
      const ts = bn ? tss.get(bn) : 0;
      if (ts) {
        item.timestamp = ts;
        item.timestampLabel = tsLabel(ts);
      }
    }
  } catch (e) {
    console.warn('Timestamp enrichment failed (times stay unknown):', e);
  }
}

/** Fetch block timestamps in parallel (concurrency-limited). */
async function fetchBlockTimestamps(blockNumbers) {
  const client = getPublicClient();
  const timestamps = new Map();
  const CONCURRENCY = 8;
  let next = 0;
  async function worker() {
    while (next < blockNumbers.length) {
      const bn = blockNumbers[next++];
      try {
        const block = await client.getBlock({ blockNumber: bn });
        timestamps.set(bn, Number(block.timestamp));
      } catch {
        timestamps.set(bn, 0);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, blockNumbers.length) }, worker));
  return timestamps;
}

/* ── Mint history ── */
async function fetchMintHistory(address) {
  const requestIds = await readHub('getUserMintRequests', [address]);
  if (!requestIds || requestIds.length === 0) return [];

  const items = [];
  for (const id of requestIds) {
    try {
      const req = await readHub('getMintRequest', [id]);
      const status = Number(req.status);
      const statusInfo = MINT_STATUS[status] || { label: `Status ${status}`, class: 'status-unknown' };
      items.push({
        kind: 'mint',
        type: 'Mint',
        requestId: id,
        amount: formatToken(req.xmrAmount, DECIMALS.XMR),
        amountLabel: `${formatToken(req.xmrAmount, DECIMALS.XMR)} XMR → ${formatToken(req.wsxmrAmount, DECIMALS.wsXMR)} wsXMR`,
        vault: req.lpVault,
        status: statusInfo.label,
        statusClass: statusInfo.class,
        _deadline: Number(req.timeout) || 0,
        timestamp: 0,
        timestampLabel: '—',
        details: [
          { label: 'Request ID', value: formatAddr(id) },
          { label: 'LP Vault', value: formatAddr(req.lpVault) },
          { label: 'Fee', value: formatToken(req.feeAmount, DECIMALS.wsXMR) + ' wsXMR' }
        ]
      });
    } catch (e) {
      console.warn('Failed to fetch mint request', id, e);
    }
  }
  return items;
}

/* ── Burn history ── */
async function fetchBurnHistory(address) {
  const requestIds = await readHub('getUserBurnRequests', [address]);
  if (!requestIds || requestIds.length === 0) return [];

  const items = [];
  for (const id of requestIds) {
    try {
      const req = await readHub('getBurnRequest', [id]);
      const status = Number(req.status);
      const statusInfo = BURN_STATUS[status] || { label: `Status ${status}`, class: 'status-unknown' };
      items.push({
        kind: 'burn',
        type: 'Burn',
        requestId: id,
        amount: formatToken(req.wsxmrAmount, DECIMALS.wsXMR),
        amountLabel: `${formatToken(req.wsxmrAmount, DECIMALS.wsXMR)} wsXMR → ${formatToken(req.xmrAmount, DECIMALS.XMR)} XMR`,
        vault: req.lpVault,
        status: statusInfo.label,
        statusClass: statusInfo.class,
        claimable: status === 4, // COMPLETED — LP revealed its secret, XMR claimable
        _deadline: Number(req.deadline) || 0,
        timestamp: 0,
        timestampLabel: '—',
        details: [
          { label: 'Request ID', value: formatAddr(id) },
          { label: 'LP Vault', value: formatAddr(req.lpVault) },
          { label: 'Locked Collateral', value: formatToken(req.lockedCollateral, 18) + ' ' + ASSET.collateral }
        ]
      });
    } catch (e) {
      console.warn('Failed to fetch burn request', id, e);
    }
  }
  return items;
}

/* ── Transfer history ── */
async function fetchTransferHistory(address) {
  const client = getPublicClient();
  const currentBlock = await client.getBlockNumber();
  // ~5.5h lookback in wall time converted to blocks for the active chain —
  // wide enough for recent activity, small enough for a chunked scan.
  const lookback = BigInt(Math.round(5.5 * 3600 / (getActiveChain()?.blockTimeSec || 1)));
  const fromBlock = currentBlock > lookback ? currentBlock - lookback : 0n;

  const [outEvents, inEvents] = await Promise.all([
    getPastEvents(CONTRACTS.wsxmrToken, TRANSFER_ABI, 'Transfer', fromBlock, 'latest', { from: address }).catch(() => []),
    getPastEvents(CONTRACTS.wsxmrToken, TRANSFER_ABI, 'Transfer', fromBlock, 'latest', { to: address }).catch(() => [])
  ]);

  // Fetch block timestamps in parallel (concurrency-limited)
  const blockNumbers = [...new Set([...outEvents, ...inEvents].map(ev => ev.blockNumber))];
  const blockTimestamps = await fetchBlockTimestamps(blockNumbers);

  const items = [];
  for (const ev of outEvents) {
    items.push({
      kind: 'transfer',
      type: 'Sent wsXMR',
      requestId: ev.transactionHash,
      amount: formatToken(ev.args.value, DECIMALS.wsXMR),
      amountLabel: `-${formatToken(ev.args.value, DECIMALS.wsXMR)} wsXMR`,
      vault: ev.args.to,
      status: 'Confirmed',
      statusClass: 'status-completed',
      timestamp: blockTimestamps.get(ev.blockNumber) || 0,
      timestampLabel: tsLabel(blockTimestamps.get(ev.blockNumber) || 0),
      details: [
        { label: 'To', value: formatAddr(ev.args.to) },
        { label: 'Tx', value: `<a href="${explorerTxUrl(ev.transactionHash)}" target="_blank" rel="noopener">${formatAddr(ev.transactionHash)} ↗</a>` }
      ]
    });
  }
  for (const ev of inEvents) {
    items.push({
      kind: 'transfer',
      type: 'Received wsXMR',
      requestId: ev.transactionHash,
      amount: formatToken(ev.args.value, DECIMALS.wsXMR),
      amountLabel: `+${formatToken(ev.args.value, DECIMALS.wsXMR)} wsXMR`,
      vault: ev.args.from,
      status: 'Confirmed',
      statusClass: 'status-completed',
      timestamp: blockTimestamps.get(ev.blockNumber) || 0,
      timestampLabel: tsLabel(blockTimestamps.get(ev.blockNumber) || 0),
      details: [
        { label: 'From', value: formatAddr(ev.args.from) },
        { label: 'Tx', value: `<a href="${explorerTxUrl(ev.transactionHash)}" target="_blank" rel="noopener">${formatAddr(ev.transactionHash)} ↗</a>` }
      ]
    });
  }
  return items;
}

/* ── Render ── */
function renderHistory() {
  const list = document.getElementById('history-list');
  const filtered = currentFilter === 'all'
    ? allHistory
    : allHistory.filter((h) => h.kind === currentFilter);

  if (filtered.length === 0) {
    list.innerHTML = '<div class="history-empty">No transactions yet.</div>';
    return;
  }

  list.innerHTML = filtered.map((item) => {
    const detailsHtml = item.details.map((d) =>
      `<div class="history-detail"><span class="lbl">${d.label}</span><span class="val">${d.value}</span></div>`
    ).join('');

    const iconSvg = item.kind === 'mint'
      ? '<svg viewBox="0 0 24 24" stroke="var(--teal)"><path d="M12 3l8 4v5c0 5-3.5 8-8 9-4.5-1-8-4-8-9V7z"/><path d="M9 12l2 2 4-4"/></svg>'
      : item.kind === 'burn'
      ? '<svg viewBox="0 0 24 24" stroke="var(--xmr)"><path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072 0-2.2.6-3 1.5"/><path d="M12 2 2 7l10 5 10-5z"/><path d="M2 17l10 5 10-5"/></svg>'
      : '<svg viewBox="0 0 24 24" stroke="var(--amber)"><path d="M7 17l9.2-9.2M17 8V2H7v13"/><circle cx="14" cy="14" r="2"/><path d="M2 17h10"/><path d="M2 12h5"/></svg>';

    return `
      <div class="history-row">
        <div class="history-row-header">
          <span class="history-type">${iconSvg} ${item.type}</span>
          <span class="history-status ${item.statusClass}">${item.status}</span>
        </div>
        <div class="history-details">
          <div class="history-detail">
            <span class="lbl">Amount</span>
            <span class="val">${item.amountLabel}</span>
          </div>
          <div class="history-detail">
            <span class="lbl">Time</span>
            <span class="val">${item.timestampLabel}</span>
          </div>
          ${detailsHtml}
        </div>
        ${item.claimable ? `<button class="claim-xmr-btn" data-request-id="${item.requestId}" style="margin-top:0.75rem;padding:0.5rem 1rem;border-radius:8px;border:1px solid var(--xmr,#f97316);background:transparent;color:var(--xmr,#f97316);font-weight:600;cursor:pointer;">Claim XMR</button>` : ''}
      </div>
    `;
  }).join('');

  // Delegated click handler for claim buttons
  list.onclick = async (e) => {
    const btn = e.target.closest('.claim-xmr-btn');
    if (!btn) return;
    const requestId = btn.dataset.requestId;
    btn.disabled = true;
    btn.textContent = 'Loading keys…';
    try {
      const { showBurnKeysFallback } = await import('./ui.js?v=3.74');
      let keysResult;
      if (getActiveChain()?.evm === false) {
        keysResult = await buildSolanaBurnClaimKeys(requestId);
      } else {
        const { buildBurnClaimKeys } = await import('./burnSweep.js?v=3.74');
        keysResult = await buildBurnClaimKeys(requestId);
      }
      const { keys, sharedAddress, restoreHeight } = keysResult;
      showBurnKeysFallback(keys, restoreHeight, sharedAddress);
    } catch (err) {
      console.error('Claim failed:', err);
      const message = err.message || 'Could not rebuild your claim keys.';
      try {
        const { showError } = await import('./ui.js?v=3.74');
        showError('Cannot Claim XMR', message);
      } catch {
        window.alert('Cannot Claim XMR: ' + message);
      }
    } finally {
      btn.disabled = false;
      btn.textContent = 'Claim XMR';
    }
  };
}

init().catch(console.error);
