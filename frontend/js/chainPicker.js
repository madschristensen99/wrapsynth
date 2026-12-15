// Chain selection — shared by every page.
//
// Order of precedence: ?chain= deep link → saved choice → first deployed
// chain (BNB). No modal — the header pill lets users switch anytime and the
// pick is remembered in localStorage.
//
// bootChain() MUST run before initializeClients()/readHub()/writeHub() —
// it resolves the active chain and populates CONTRACTS from the chain's
// deployment manifest.

import { CHAINS, setActiveChain, getActiveChain, getActiveChainKey, loadDeployment, experimentalChainsEnabled } from './config.js?v=3.94';

const escapeHtml = (value) => String(value ?? '').replace(/[&<>'"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c]));

const STORAGE_KEY = 'wrapsynth-active-chain';

/** Keys of chains that have a deployment manifest served. */
export async function deployedChains() {
    const out = [];
    const includeExperimental = experimentalChainsEnabled();
    for (const key of Object.keys(CHAINS)) {
        if (CHAINS[key].experimental && !includeExperimental) continue;
        if (await loadDeployment(key)) out.push(key);
    }
    return out;
}

/**
 * Resolve the active chain and return its key.
 * ?chain= param → saved → first-deployed.
 * Returns null when nothing is deployed at all.
 */
export async function bootChain() {
    const deployed = await deployedChains();
    if (deployed.length === 0) {
        console.error('[CHAIN] No deployment manifests found — nothing deployed?');
        return null;
    }

    // Deep link: ?chain=bnb overrides the saved choice
    const urlKey = new URLSearchParams(location.search).get('chain');
    if (urlKey && deployed.includes(urlKey)) {
        localStorage.setItem(STORAGE_KEY, urlKey);
        await setActiveChain(urlKey);
        return urlKey;
    }

    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved && deployed.includes(saved)) {
        await setActiveChain(saved);
        return saved;
    }
    await setActiveChain(deployed[0]);
    return deployed[0];
}

/** Chain logo + collateral-token logo as overlapping round badges. */
function iconPair(c, size = 20) {
    const badge = (src, letter, off) => src
        ? `<img src="${escapeHtml(src)}" alt="" style="width:${size}px;height:${size}px;border-radius:50%;object-fit:cover;${off}background:#222" data-icon-size="${size}" data-fallback-letter="${escapeHtml(letter)}">`
        : `<span style="display:inline-flex;width:${size}px;height:${size}px;border-radius:50%;background:#444;color:#fff;align-items:center;justify-content:center;font-size:${size * .55}px;font-weight:700;${off}">${escapeHtml(letter)}</span>`;
    const collateralBadge = c.collateral.icon ? badge(c.collateral.icon, c.collateral.symbol[0], '') : '';
    const chainOffset = collateralBadge ? 'margin-left:-8px;border:2px solid var(--card,#14181f);' : '';
    return `<span style="display:inline-flex;align-items:center;flex:none">${collateralBadge}${badge(c.chainIcon, c.name[0], chainOffset)}</span>`;
}

/** Replace broken badge images without inline onerror handlers (CSP-safe). */
export function wireIconFallbacks(root) {
    root?.querySelectorAll?.('img[data-fallback-letter]').forEach((img) => {
        if (img.dataset.fallbackWired) return;
        img.dataset.fallbackWired = '1';
        img.addEventListener('error', () => {
            const size = Number(img.dataset.iconSize || 20);
            const span = document.createElement('span');
            span.style.cssText = img.getAttribute('style') || '';
            span.style.display = 'inline-flex';
            span.style.alignItems = 'center';
            span.style.justifyContent = 'center';
            span.style.background = '#444';
            span.style.color = '#fff';
            span.style.fontWeight = '700';
            span.style.fontSize = `${size * .55}px`;
            span.textContent = img.dataset.fallbackLetter || '?';
            img.replaceWith(span);
        }, { once: true });
    });
}

/**
 * Bind a <select> element to chain state. Options show every registry chain;
 * undeployed ones are disabled. On change: setActiveChain → persist →
 * wallet chain switch (if connected) → 'wrapsynth:chainChanged' fires for
 * page modules to re-render.
 */
export async function initChainPicker(selectEl) {
    if (!selectEl) return;
    const deployed = await deployedChains();

    // Single-chain deployment (Solana is the live track): render a static
    // label — no dropdown, no arrow, nothing to switch to.
    if (Object.keys(CHAINS).length <= 1) {
        const active = CHAINS[getActiveChainKey()] || CHAINS[Object.keys(CHAINS)[0]];
        const wrap = document.createElement('div');
        wrap.className = 'pill chain-picker';
        wrap.innerHTML = active
            ? `${iconPair(active, 18)}<span>${active.name}</span>`
            : 'Solana';
        wireIconFallbacks(wrap);
        selectEl.replaceWith(wrap);
        return;
    }

}
